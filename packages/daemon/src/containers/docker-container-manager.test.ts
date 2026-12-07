import { execFileSync, spawn } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import type Database from 'better-sqlite3';
import type Dockerode from 'dockerode';
import pino from 'pino';
import tar from 'tar-stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestDb } from '../test-utils/mock-helpers.js';
import { INTEGRATION_TEST_TIMEOUT_MS } from '../test-utils/test-budgets.js';
import {
  DockerContainerManager,
  STREAMING_TERMINATION_TIMEOUT_MS,
  terminateStreamingProcessGroupScript,
} from './docker-container-manager.js';

// ─── Mock helpers ────────────────────────────────────────────

const logger = pino({ level: 'silent' });
const custodyDatabases: Database.Database[] = [];
function emptyCustodyDatabase() {
  // Exercise every production custody guard against the real current schema.
  // A hand-written subset silently falls behind new retention migrations.
  const db = createTestDb();
  custodyDatabases.push(db);
  return db;
}
afterEach(() => {
  for (const db of custodyDatabases.splice(0)) db.close();
});

/** Create a fake Docker container with controllable methods. */
function createMockContainer(overrides: Record<string, unknown> = {}) {
  return {
    id: 'abc123deadbeef',
    start: vi.fn().mockResolvedValue(undefined),
    stop: vi.fn().mockResolvedValue(undefined),
    remove: vi.fn().mockResolvedValue(undefined),
    inspect: vi.fn().mockResolvedValue({ State: { Running: true } }),
    putArchive: vi.fn().mockResolvedValue(undefined),
    getArchive: vi.fn(),
    exec: vi.fn(),
    ...overrides,
  };
}

/** Create a fake multiplexed stream that ends immediately. */
function createMockMuxStream(stdout = '', stderr = '') {
  const stream = new PassThrough();
  // Tag it so the demux mock can identify it
  (stream as PassThrough & { _mockStdout?: string; _mockStderr?: string })._mockStdout = stdout;
  (stream as PassThrough & { _mockStdout?: string; _mockStderr?: string })._mockStderr = stderr;
  // Drain readable side so 'end' event fires when we call .end()
  stream.resume();
  process.nextTick(() => stream.end());
  return stream;
}

/** Create a fake exec object. */
function createMockExec(exitCode = 0) {
  const muxStream = createMockMuxStream();
  return {
    exec: {
      start: vi.fn().mockResolvedValue(muxStream),
      inspect: vi.fn().mockResolvedValue({ Running: false, ExitCode: exitCode }),
    },
    stream: muxStream,
  };
}

function createMockDocker(container = createMockContainer(), engineId = 'fixture-engine-1') {
  const image = {
    inspect: vi.fn().mockResolvedValue({ Id: 'image-123' }),
  };
  return {
    info: vi.fn().mockResolvedValue({ ID: engineId }),
    createContainer: vi.fn().mockResolvedValue(container),
    getContainer: vi.fn().mockReturnValue(container),
    getImage: vi.fn().mockReturnValue(image),
    pull: vi.fn().mockResolvedValue(createMockMuxStream()),
    listContainers: vi.fn().mockResolvedValue([]),
    modem: {
      followProgress: vi.fn(
        (
          _stream: NodeJS.ReadableStream,
          onComplete: (err: Error | null) => void,
          _onProgress?: (event: unknown) => void,
        ) => onComplete(null),
      ),
      demuxStream: vi.fn(
        (
          stream: { _mockStdout?: string; _mockStderr?: string },
          stdoutWriter: NodeJS.WritableStream,
          stderrWriter: NodeJS.WritableStream,
        ) => {
          // Write mock data if present
          if (stream._mockStdout) stdoutWriter.write(stream._mockStdout);
          if (stream._mockStderr) stderrWriter.write(stream._mockStderr);
        },
      ),
    },
  } as unknown as Dockerode;
}

// ─── Tests ───────────────────────────────────────────────────

describe('DockerContainerManager', () => {
  let docker: ReturnType<typeof createMockDocker>;
  let container: ReturnType<typeof createMockContainer>;
  let manager: DockerContainerManager;

  beforeEach(() => {
    vi.restoreAllMocks();
    container = createMockContainer();
    docker = createMockDocker(container);
    manager = new DockerContainerManager({ docker, logger });
  });

  it('binds exact full container IDs to their actual Docker engine, not pod labels', async () => {
    const id = 'a'.repeat(64);
    container.inspect.mockResolvedValue({ Id: id, Config: { Labels: { podId: 'owner' } } });
    const first = await manager.getResourceKey(id);
    const other = new DockerContainerManager({
      docker: createMockDocker(container, 'fixture-engine-2'),
      logger,
    });
    expect(first).not.toBe(await other.getResourceKey(id));
    expect(JSON.parse(first)).toEqual(['docker', 'fixture-engine-1', id]);
    await expect(manager.getResourceKey('a'.repeat(12))).rejects.toMatchObject({
      code: 'CONTAINER_RESOURCE_IDENTITY_UNAVAILABLE',
    });
    container.inspect.mockResolvedValue({ Id: 'b'.repeat(64) });
    await expect(manager.getResourceKey(id)).rejects.toMatchObject({
      code: 'CONTAINER_RESOURCE_IDENTITY_UNAVAILABLE',
    });
  });
  it('captures immutable image and configured resources, retaining unknown values as null', async () => {
    container.inspect.mockResolvedValue({
      Image: `sha256:${'a'.repeat(64)}`,
      Mounts: [],
      HostConfig: { Memory: 1024, NanoCpus: 2500000000, NetworkMode: 'none' },
    });
    expect(await manager.getExecutionMetadata('container')).toEqual({
      workspaceStorage: 'container',
      imageDigest: `sha256:${'a'.repeat(64)}`,
      memoryLimitBytes: 1024,
      cpuLimit: 2.5,
      networkMode: 'none',
    });
    container.inspect.mockResolvedValue({ Image: 'node:mutable', HostConfig: { Memory: 0 } });
    expect(await manager.getExecutionMetadata('container')).toEqual({
      workspaceStorage: 'unknown',
      imageDigest: null,
      memoryLimitBytes: null,
      cpuLimit: null,
      networkMode: null,
    });
  });
  it.each([
    '/workspace',
    '/workspace/reports',
    '/',
  ])('identifies workspace mount %s as shared custody risk', async (destination) => {
    container.inspect.mockResolvedValue({
      Image: 'node:mutable',
      Mounts: [{ Destination: destination }],
    });
    expect((await manager.getExecutionMetadata('container')).workspaceStorage).toBe('mounted');
  });

  // ─── spawn() ────────────────────────────────────────────

  it('records the backend identity before starting and refuses start when persistence fails', async () => {
    const exec = { id: 'e'.repeat(64), start: vi.fn().mockResolvedValue(new PassThrough()) };
    container.exec.mockResolvedValue(exec);
    const record = vi.fn(() => {
      expect(exec.start).not.toHaveBeenCalled();
      throw new Error('Database unavailable');
    });
    await expect(
      manager.execStreaming('c'.repeat(64), ['codex'], { onProcessCreated: record }),
    ).rejects.toThrow('Database unavailable');
    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({ backend: 'docker', containerId: 'c'.repeat(64), execId: exec.id }),
    );
    expect(exec.start).not.toHaveBeenCalled();
  });

  it('requires exact backend ownership and an observed exit after terminating a recorded process', async () => {
    const identity = {
      backend: 'docker' as const,
      containerId: 'c'.repeat(64),
      execId: 'e'.repeat(64),
      pidPath: '/tmp/.autopod-stream-exec-11111111-1111-1111-1111-111111111111.pid',
    };
    const inspect = vi
      .fn()
      .mockResolvedValueOnce({
        ID: identity.execId,
        ContainerID: identity.containerId,
        Running: true,
      })
      .mockResolvedValueOnce({
        ID: identity.execId,
        ContainerID: identity.containerId,
        Running: false,
        ExitCode: 137,
      });
    docker.getExec = vi.fn().mockReturnValue({ inspect });
    const terminate = vi
      .spyOn(manager, 'execInContainer')
      .mockResolvedValue({ exitCode: 0, stdout: '', stderr: '' });
    expect(await manager.terminateRecordedExec(identity)).toBe(137);
    expect(terminate).toHaveBeenCalledOnce();
    inspect.mockResolvedValue({
      ID: identity.execId,
      ContainerID: identity.containerId,
      Running: true,
    });
    await expect(manager.terminateRecordedExec(identity)).rejects.toThrow();
    terminate.mockClear();
    inspect.mockResolvedValue({
      ID: identity.execId,
      ContainerID: 'another',
      Running: false,
      ExitCode: 0,
    });
    await expect(manager.terminateRecordedExec(identity)).rejects.toThrow('ownership');
    expect(terminate).not.toHaveBeenCalled();
    inspect.mockRejectedValue(new Error('Not found'));
    await expect(manager.terminateRecordedExec(identity)).rejects.toThrow('Not found');
  });

  describe('spawn()', () => {
    const baseConfig = {
      image: 'node:22-alpine',
      podId: 'sess-abc',
      env: { POD_ID: 'sess-abc', PORT: '3000' },
    };

    it.each([
      'bound',
      'changed engine',
      'unknown engine',
      'wrong ID',
      'wrong run',
      '404',
    ])('records reviewer custody only at exact labeled creation: %s', async (result) => {
      container.id = 'b'.repeat(64);
      const run = 'review-fixture';
      const labels = {
        'com.autopod.pod-id': run,
        'com.autopod.resource-identity': result === 'wrong run' ? 'other' : run,
      };
      container.inspect.mockResolvedValue({
        Id: result === 'wrong ID' ? 'a'.repeat(64) : container.id,
        Config: { Labels: labels },
      });
      if (result === '404') container.inspect.mockRejectedValue({ statusCode: 404 });
      if (result === 'changed engine')
        docker.info = vi
          .fn()
          .mockResolvedValueOnce({ ID: 'before' })
          .mockResolvedValue({ ID: 'after' });
      if (result === 'unknown engine')
        docker.info = vi.fn().mockRejectedValue(new Error('unavailable'));
      const created = vi.fn();
      const bind = vi.fn(() => {
        expect(created).toHaveBeenCalledWith(container.id);
        expect(container.start).not.toHaveBeenCalled();
      });
      await manager.spawn({
        ...baseConfig,
        podId: run,
        resourceIdentity: run,
        env: {},
        onCreated: created,
        onReviewerDockerBinding: bind,
      });
      expect(docker.createContainer).toHaveBeenCalledWith(
        expect.objectContaining({
          Labels: { 'com.autopod.pod-id': run, 'com.autopod.resource-identity': run },
        }),
      );
      if (result === 'bound') expect(bind).toHaveBeenCalledWith('fixture-engine-1', container.id);
      else expect(bind).not.toHaveBeenCalled();
    });

    it('creates and starts a container with correct name', async () => {
      const id = await manager.spawn(baseConfig);

      expect(id).toBe('abc123deadbeef');
      expect(docker.createContainer).toHaveBeenCalledWith(
        expect.objectContaining({
          Image: 'node:22-alpine',
          name: 'autopod-sess-abc',
          Cmd: ['sleep', 'infinity'],
          WorkingDir: '/workspace',
        }),
      );
      expect(container.start).toHaveBeenCalledTimes(1);
    });

    it('supports a repo-free working directory without exposing the host gateway', async () => {
      await manager.spawn({
        ...baseConfig,
        workingDir: '/tmp',
        networkName: 'autopod-system-decision',
        exposeHostGateway: false,
      });

      expect(docker.createContainer).toHaveBeenCalledWith(
        expect.objectContaining({
          WorkingDir: '/tmp',
          HostConfig: expect.not.objectContaining({
            ExtraHosts: expect.anything(),
          }),
        }),
      );
    });

    it('does not pull when the image is already present locally', async () => {
      await manager.spawn(baseConfig);

      expect(docker.getImage).toHaveBeenCalledWith('node:22-alpine');
      expect(docker.pull).not.toHaveBeenCalled();
    });

    it('pulls a missing image before creating the container', async () => {
      docker.getImage.mockReturnValue({
        inspect: vi.fn().mockRejectedValue({ statusCode: 404 }),
      });

      await manager.spawn(baseConfig);

      expect(docker.pull).toHaveBeenCalledWith('node:22-alpine');
      expect(docker.modem.followProgress).toHaveBeenCalled();
      expect(docker.createContainer).toHaveBeenCalledWith(
        expect.objectContaining({ Image: 'node:22-alpine' }),
      );
    });

    it('does not pull missing local Autopod warm images from Docker Hub', async () => {
      docker.getImage.mockReturnValue({
        inspect: vi.fn().mockRejectedValue({ statusCode: 404 }),
      });

      await expect(
        manager.spawn({
          ...baseConfig,
          image: 'autopod/teamplanner-base:latest',
        }),
      ).rejects.toThrow(
        'Local Autopod warm image "autopod/teamplanner-base:latest" is recorded on the profile but is not present in this Docker daemon. Rebuild it with `ap profile warm teamplanner-base --rebuild`, then resume the pod.',
      );

      expect(docker.pull).not.toHaveBeenCalled();
      expect(docker.createContainer).not.toHaveBeenCalled();
    });

    it('uses the authenticated image puller for missing ACR images', async () => {
      docker.getImage.mockReturnValue({
        inspect: vi.fn().mockRejectedValue({ statusCode: 404 }),
      });
      const imagePuller = {
        canPull: vi.fn((image: string) => image.startsWith('myregistry.azurecr.io/')),
        pull: vi.fn().mockResolvedValue(undefined),
      };
      manager = new DockerContainerManager({ docker, logger, imagePuller });

      await manager.spawn({
        ...baseConfig,
        image: 'myregistry.azurecr.io/autopod/test-app:latest',
      });

      expect(imagePuller.canPull).toHaveBeenCalledWith(
        'myregistry.azurecr.io/autopod/test-app:latest',
      );
      expect(imagePuller.pull).toHaveBeenCalledWith(
        'myregistry.azurecr.io/autopod/test-app:latest',
      );
      expect(docker.pull).not.toHaveBeenCalled();
      expect(docker.createContainer).toHaveBeenCalledWith(
        expect.objectContaining({ Image: 'myregistry.azurecr.io/autopod/test-app:latest' }),
      );
    });

    it('uses a real init to reap orphaned agent, tool and test children', async () => {
      await manager.spawn(baseConfig);
      expect(docker.createContainer).toHaveBeenCalledWith(
        expect.objectContaining({
          HostConfig: expect.objectContaining({ Init: true, AutoRemove: false }),
        }),
      );
    });

    it('maps env vars to KEY=VALUE format', async () => {
      await manager.spawn(baseConfig);

      const createCall = docker.createContainer.mock.calls[0]?.[0];
      expect(createCall.Env).toEqual(expect.arrayContaining(['POD_ID=sess-abc', 'PORT=3000']));
    });

    it('configures port bindings when ports provided', async () => {
      await manager.spawn({
        ...baseConfig,
        ports: [{ container: 3000, host: 12345 }],
      });

      const createCall = docker.createContainer.mock.calls[0]?.[0];
      expect(createCall.ExposedPorts).toEqual({ '3000/tcp': {} });
      expect(createCall.HostConfig.PortBindings).toEqual({
        '3000/tcp': [{ HostPort: '12345' }],
      });
    });

    it('configures multiple port bindings', async () => {
      await manager.spawn({
        ...baseConfig,
        ports: [
          { container: 3000, host: 12345 },
          { container: 8080, host: 54321 },
        ],
      });

      const createCall = docker.createContainer.mock.calls[0]?.[0];
      expect(createCall.ExposedPorts).toEqual({
        '3000/tcp': {},
        '8080/tcp': {},
      });
      expect(createCall.HostConfig.PortBindings).toEqual({
        '3000/tcp': [{ HostPort: '12345' }],
        '8080/tcp': [{ HostPort: '54321' }],
      });
    });

    it('skips port config when no ports provided', async () => {
      await manager.spawn(baseConfig);

      const createCall = docker.createContainer.mock.calls[0]?.[0];
      expect(createCall.ExposedPorts).toEqual({});
      expect(createCall.HostConfig.PortBindings).toBeUndefined();
    });

    it('configures volume binds', async () => {
      await manager.spawn({
        ...baseConfig,
        volumes: [{ host: '/tmp/worktree/abc', container: '/workspace' }],
      });

      const createCall = docker.createContainer.mock.calls[0]?.[0];
      expect(createCall.HostConfig.Binds).toEqual(['/tmp/worktree/abc:/workspace']);
    });

    it('configures read-only volume binds', async () => {
      await manager.spawn({
        ...baseConfig,
        volumes: [{ host: '/tmp/spec/abc', container: '/autopod/spec', readOnly: true }],
      });

      const createCall = docker.createContainer.mock.calls[0]?.[0];
      expect(createCall.HostConfig.Binds).toEqual(['/tmp/spec/abc:/autopod/spec:ro']);
    });

    it('applies the CPU cap when nanoCpus provided', async () => {
      await manager.spawn({ ...baseConfig, nanoCpus: 2 * 1e9 });

      const createCall = docker.createContainer.mock.calls[0]?.[0];
      expect(createCall.HostConfig.NanoCpus).toBe(2 * 1e9);
    });

    it('leaves CPU unbounded when nanoCpus omitted', async () => {
      await manager.spawn(baseConfig);

      const createCall = docker.createContainer.mock.calls[0]?.[0];
      expect(createCall.HostConfig.NanoCpus).toBeUndefined();
    });

    it('skips volume config when no volumes provided', async () => {
      await manager.spawn(baseConfig);

      const createCall = docker.createContainer.mock.calls[0]?.[0];
      expect(createCall.HostConfig.Binds).toBeUndefined();
    });

    it('sets NetworkMode and adds NET_ADMIN/SETGID/SETUID when networkName provided', async () => {
      await manager.spawn({
        ...baseConfig,
        networkName: 'autopod-net',
      });

      const createCall = docker.createContainer.mock.calls[0]?.[0];
      expect(createCall.HostConfig.NetworkMode).toBe('autopod-net');
      // SETGID/SETUID are required for dnsmasq to drop privileges to `nobody`.
      expect(createCall.HostConfig.CapAdd).toEqual(['NET_ADMIN', 'SETGID', 'SETUID']);
    });

    it('adds SETPCAP only when a trusted runtime will drop its capability set', async () => {
      await manager.spawn({
        ...baseConfig,
        networkName: 'autopod-net',
        enableCapabilityDrop: true,
      });

      const createCall = docker.createContainer.mock.calls[0]?.[0];
      expect(createCall.HostConfig.CapAdd).toEqual(['NET_ADMIN', 'SETGID', 'SETUID', 'SETPCAP']);
    });

    it('gives managed root setup mount ownership and cross-uid process cleanup capabilities', async () => {
      await manager.spawn({
        ...baseConfig,
        networkName: 'autopod-net',
        managedSpecDigest: `sha256:${'a'.repeat(64)}`,
      });
      const createCall = docker.createContainer.mock.calls[0]?.[0];
      expect(createCall.HostConfig.CapAdd).toEqual([
        'NET_ADMIN',
        'SETGID',
        'SETUID',
        'CHOWN',
        'FOWNER',
        'DAC_OVERRIDE',
        'KILL',
      ]);
      expect(createCall.User).toBe('autopod');
      expect(createCall.HostConfig.SecurityOpt).toContain('no-new-privileges:true');
    });

    it('does NOT set NetworkMode when networkName absent', async () => {
      await manager.spawn(baseConfig);

      const createCall = docker.createContainer.mock.calls[0]?.[0];
      expect(createCall.HostConfig.NetworkMode).toBeUndefined();
      expect(createCall.HostConfig.CapAdd).toBeUndefined();
    });

    it('always sets CapDrop=ALL and no-new-privileges', async () => {
      await manager.spawn(baseConfig);

      const createCall = docker.createContainer.mock.calls[0]?.[0];
      expect(createCall.HostConfig.CapDrop).toEqual(['ALL']);
      expect(createCall.HostConfig.SecurityOpt).toEqual(
        expect.arrayContaining(['no-new-privileges:true']),
      );
    });

    it('applies firewall script after container starts', async () => {
      // Mock the exec for applyFirewall
      const execObj = createMockExec(0);
      container.exec.mockResolvedValue(execObj.exec);

      await manager.spawn({
        ...baseConfig,
        firewallScript: '#!/bin/sh\niptables -A OUTPUT -j DROP',
      });

      // writeFile was called (for the firewall script)
      expect(container.putArchive).toHaveBeenCalled();
      // exec was called (to run the firewall script)
      expect(container.exec).toHaveBeenCalledWith(
        expect.objectContaining({
          Cmd: ['sh', '/tmp/firewall.sh'],
          User: 'root',
        }),
      );
    });

    it('continues without isolation when firewall application fails (allow-all / no mode)', async () => {
      container.exec.mockRejectedValue(new Error('iptables not found'));

      const id = await manager.spawn({
        ...baseConfig,
        firewallScript: '#!/bin/sh\nexit 1',
      });

      // Should still return container ID (graceful degradation)
      expect(id).toBe('abc123deadbeef');
    });

    it('continues without isolation when firewall fails for allow-all mode (no isolation to lose)', async () => {
      container.exec.mockRejectedValue(new Error('iptables not found'));

      const id = await manager.spawn({
        ...baseConfig,
        firewallScript: '#!/bin/sh\nexit 1',
        networkPolicyMode: 'allow-all',
      });

      expect(id).toBe('abc123deadbeef');
    });

    it('aborts spawn and removes container when firewall fails for deny-all mode (fail-closed default)', async () => {
      container.exec.mockRejectedValue(new Error('ip6tables not found'));
      docker.getContainer.mockReturnValue(container);

      await expect(
        manager.spawn({
          ...baseConfig,
          firewallScript: '#!/bin/sh\nexit 1',
          networkPolicyMode: 'deny-all',
        }),
      ).rejects.toThrow(/Firewall setup failed for deny-all pod/);

      // Container must have been force-removed
      expect(container.remove).toHaveBeenCalledWith({ force: true });
    });

    it('aborts spawn and removes container when firewall fails for restricted mode (fail-closed default)', async () => {
      container.exec.mockRejectedValue(new Error('iptables failure'));
      docker.getContainer.mockReturnValue(container);

      await expect(
        manager.spawn({
          ...baseConfig,
          firewallScript: '#!/bin/sh\nexit 1',
          networkPolicyMode: 'restricted',
        }),
      ).rejects.toThrow(/Firewall setup failed for restricted pod/);

      expect(container.remove).toHaveBeenCalledWith({ force: true });
    });

    it('opts out of fail-closed when AUTOPOD_FAIL_OPEN_FIREWALL=1 is set', async () => {
      const originalEnv = process.env.AUTOPOD_FAIL_OPEN_FIREWALL;
      process.env.AUTOPOD_FAIL_OPEN_FIREWALL = '1';
      try {
        container.exec.mockRejectedValue(new Error('iptables not found'));

        const id = await manager.spawn({
          ...baseConfig,
          firewallScript: '#!/bin/sh\nexit 1',
          networkPolicyMode: 'deny-all',
        });

        // Flag set → graceful degradation, but logged loudly
        expect(id).toBe('abc123deadbeef');
      } finally {
        if (originalEnv === undefined) {
          Reflect.deleteProperty(process.env, 'AUTOPOD_FAIL_OPEN_FIREWALL');
        } else {
          process.env.AUTOPOD_FAIL_OPEN_FIREWALL = originalEnv;
        }
      }
    });

    it('removes stale container on 409 and retries', async () => {
      manager = new DockerContainerManager({
        docker,
        logger,
        managedDatabase: emptyCustodyDatabase(),
      });
      const freshContainer = createMockContainer({ id: 'fresh123' });
      const staleContainer = createMockContainer({
        inspect: vi.fn().mockResolvedValue({ Id: 'a'.repeat(64) }),
      });

      // First createContainer → 409, second → success
      docker.createContainer
        .mockRejectedValueOnce(Object.assign(new Error('name already in use'), { statusCode: 409 }))
        .mockResolvedValueOnce(freshContainer);
      docker.getContainer.mockReturnValue(staleContainer);

      const id = await manager.spawn(baseConfig);

      expect(id).toBe('fresh123');
      expect(staleContainer.stop).toHaveBeenCalledWith({ t: 5 });
      expect(staleContainer.remove).toHaveBeenCalledWith({ force: true });
      expect(docker.createContainer).toHaveBeenCalledTimes(2);
    });

    it('removes stale container on 409 even if stop fails', async () => {
      manager = new DockerContainerManager({
        docker,
        logger,
        managedDatabase: emptyCustodyDatabase(),
      });
      const freshContainer = createMockContainer({ id: 'fresh123' });
      const staleContainer = createMockContainer({
        inspect: vi.fn().mockResolvedValue({ Id: 'a'.repeat(64) }),
        stop: vi
          .fn()
          .mockRejectedValue(Object.assign(new Error('not running'), { statusCode: 304 })),
      });

      docker.createContainer
        .mockRejectedValueOnce(Object.assign(new Error('name already in use'), { statusCode: 409 }))
        .mockResolvedValueOnce(freshContainer);
      docker.getContainer.mockReturnValue(staleContainer);

      const id = await manager.spawn(baseConfig);

      expect(id).toBe('fresh123');
      expect(staleContainer.remove).toHaveBeenCalledWith({ force: true });
    });

    it('propagates errors from createContainer', async () => {
      docker.createContainer.mockRejectedValue(new Error('image not found'));

      await expect(manager.spawn(baseConfig)).rejects.toThrow('image not found');
    });

    it('propagates errors from container.start', async () => {
      container.start.mockRejectedValue(new Error('port already in use'));

      await expect(manager.spawn(baseConfig)).rejects.toThrow('port already in use');
      expect(container.remove).toHaveBeenCalledWith({ force: true });
    });
  });

  // ─── stop() ─────────────────────────────────────────────

  describe('stop()', () => {
    it('stops the container without removing it', async () => {
      await manager.stop('abc123');

      expect(container.stop).toHaveBeenCalledWith({ t: 10 });
      expect(container.remove).not.toHaveBeenCalled();
    });

    it('swallows 304 (already stopped)', async () => {
      container.stop.mockRejectedValue({ statusCode: 304 });

      await expect(manager.stop('abc123')).resolves.toBeUndefined();
    });

    it('throws unexpected errors', async () => {
      container.stop.mockRejectedValue({ statusCode: 500, message: 'internal error' });

      await expect(manager.stop('abc123')).rejects.toEqual(
        expect.objectContaining({ statusCode: 500 }),
      );
    });
  });

  // ─── start() ────────────────────────────────────────────

  describe('start()', () => {
    it('starts a stopped container', async () => {
      await manager.start('abc123');

      expect(container.start).toHaveBeenCalled();
    });

    it('does not call Docker start when the container is already listed as running', async () => {
      docker.listContainers.mockResolvedValue([
        {
          Id: 'abc123deadbeef',
          State: 'running',
          Status: 'Up 3 hours (healthy)',
        },
      ]);

      await manager.start('abc123');

      expect(container.start).not.toHaveBeenCalled();
    });

    it('swallows 304 (already running)', async () => {
      container.start.mockRejectedValue({ statusCode: 304 });

      await expect(manager.start('abc123')).resolves.toBeUndefined();
    });

    it('throws unexpected errors', async () => {
      container.start.mockRejectedValue({ statusCode: 500, message: 'internal error' });

      await expect(manager.start('abc123')).rejects.toEqual(
        expect.objectContaining({ statusCode: 500 }),
      );
    });
  });

  // ─── kill() ─────────────────────────────────────────────

  describe('kill()', () => {
    it('stops and removes the container', async () => {
      await manager.kill('abc123');

      expect(container.stop).toHaveBeenCalledWith({ t: 10 });
      expect(container.remove).toHaveBeenCalledWith({ force: true });
    });

    it('swallows 304 (already stopped) on stop', async () => {
      container.stop.mockRejectedValue({ statusCode: 304 });

      await expect(manager.kill('abc123')).resolves.toBeUndefined();
      expect(container.remove).toHaveBeenCalled();
    });

    it('swallows 404 (not found) on stop', async () => {
      container.stop.mockRejectedValue({ statusCode: 404 });

      await expect(manager.kill('abc123')).resolves.toBeUndefined();
      expect(container.remove).toHaveBeenCalled();
    });

    it('swallows 404 on remove', async () => {
      container.remove.mockRejectedValue({ statusCode: 404 });

      await expect(manager.kill('abc123')).resolves.toBeUndefined();
    });

    it('swallows 404 when entire container is already gone', async () => {
      // getContainer returns an object, but stop throws 404
      container.stop.mockRejectedValue({ statusCode: 404 });
      container.remove.mockRejectedValue({ statusCode: 404 });

      await expect(manager.kill('abc123')).resolves.toBeUndefined();
    });

    it('throws unexpected errors from stop', async () => {
      container.stop.mockRejectedValue({ statusCode: 500, message: 'internal error' });

      await expect(manager.kill('abc123')).rejects.toEqual(
        expect.objectContaining({ statusCode: 500 }),
      );
    });

    it('throws unexpected errors from remove', async () => {
      container.remove.mockRejectedValue({ statusCode: 500, message: 'disk full' });

      await expect(manager.kill('abc123')).rejects.toEqual(
        expect.objectContaining({ statusCode: 500 }),
      );
    });
  });

  // ─── getStatus() ────────────────────────────────────────

  describe('getStatus()', () => {
    it('returns "running" when container is running', async () => {
      container.inspect.mockResolvedValue({ State: { Running: true } });

      expect(await manager.getStatus('abc123')).toBe('running');
    });

    it('does not report a created container as exited', async () => {
      container.inspect.mockResolvedValue({ State: { Running: false, Status: 'created' } });
      expect(await manager.getStatus('abc123')).toBe('stopped');
      expect(await manager.getStatus('abc123', 'managed-exit')).toBe('unknown');
    });
    it('returns "stopped" after exit', async () => {
      container.inspect.mockResolvedValue({ State: { Running: false, Status: 'exited' } });
      expect(await manager.getStatus('abc123')).toBe('stopped');
      expect(await manager.getStatus('abc123', 'managed-exit')).toBe('stopped');
    });

    it('returns "unknown" when inspect throws', async () => {
      container.inspect.mockRejectedValue(new Error('not found'));

      expect(await manager.getStatus('abc123')).toBe('unknown');
    });
  });

  it('checks labeled, legacy-named and exact Docker resources before failure closeout', async () => {
    const id = 'a'.repeat(64);
    const labeled = { label: ['com.autopod.pod-id=failed-pod'] };
    const legacy = { name: ['^/autopod-failed-pod$'] };
    docker.listContainers
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ State: 'restarting' }]);
    await expect(manager.isPodExecutionStopped('failed-pod', id)).resolves.toBe(false);
    for (const filters of [labeled, legacy, { id: [id] }])
      expect(docker.listContainers).toHaveBeenCalledWith({ all: true, filters });
    docker.listContainers.mockResolvedValue([{ State: 'exited' }]);
    await expect(manager.isPodExecutionStopped('failed-pod', id)).resolves.toBe(true);
    expect(container.stop).not.toHaveBeenCalled();
    expect(container.remove).not.toHaveBeenCalled();
  });

  describe('observeFinalizationResource()', () => {
    const id = 'a'.repeat(64);
    it('reports exact running and stopped identity on this engine', async () => {
      container.inspect.mockResolvedValue({ Id: id, State: { Running: true } });
      expect(await manager.observeFinalizationResource(id)).toEqual({
        resourceKey: JSON.stringify(['docker', 'fixture-engine-1', id]),
        status: 'running',
      });
      container.inspect.mockResolvedValue({ Id: id, State: { Running: false } });
      expect((await manager.observeFinalizationResource(id)).status).toBe('stopped');
    });
    it('treats only the engine 404 as deleted, keyed by the same engine', async () => {
      container.inspect.mockRejectedValue(
        Object.assign(new Error('no such container'), { statusCode: 404 }),
      );
      const observed = await manager.observeFinalizationResource(id);
      expect(observed).toEqual({
        resourceKey: JSON.stringify(['docker', 'fixture-engine-1', id]),
        status: 'deleted',
      });
      // Same key as getResourceKey produced while the container existed.
      container.inspect.mockResolvedValue({ Id: id, State: { Running: false } });
      expect(await manager.getResourceKey(id)).toBe(observed.resourceKey);
    });
    it('fails closed for other errors, engine loss, short IDs and mismatched identity', async () => {
      container.inspect.mockRejectedValue(
        Object.assign(new Error('server error'), { statusCode: 500 }),
      );
      await expect(manager.observeFinalizationResource(id)).rejects.toThrow('server error');
      container.inspect.mockRejectedValue(new Error('socket hang up'));
      await expect(manager.observeFinalizationResource(id)).rejects.toThrow('socket hang up');
      await expect(manager.observeFinalizationResource('a'.repeat(12))).rejects.toMatchObject({
        code: 'CONTAINER_RESOURCE_IDENTITY_UNAVAILABLE',
      });
      container.inspect.mockResolvedValue({ Id: 'b'.repeat(64), State: { Running: false } });
      await expect(manager.observeFinalizationResource(id)).rejects.toMatchObject({
        code: 'CONTAINER_RESOURCE_IDENTITY_UNAVAILABLE',
      });
      (docker.info as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('engine down'));
      container.inspect.mockRejectedValue(
        Object.assign(new Error('no such container'), { statusCode: 404 }),
      );
      await expect(manager.observeFinalizationResource(id)).rejects.toThrow('engine down');
    });
  });

  // ─── writeFile() ────────────────────────────────────────

  describe('writeFile()', () => {
    it('preserves private existing parents instead of widening their archive modes', async () => {
      await manager.writeFile('abc123', '/tmp/private-transfer/chunk-0', 'bundle', {
        mode: 0o600,
        preserveParentModes: true,
      });
      const [buffer] = container.putArchive.mock.calls[0] ?? [];
      const headers = await readTarHeaders(buffer as Buffer);
      expect(headers).toHaveLength(1);
      expect(headers[0]).toMatchObject({
        name: 'tmp/private-transfer/chunk-0',
        uid: 1000,
        gid: 1000,
        mode: 0o600,
      });
    });
    it('rechecks ownership after building the archive and before dispatch', async () => {
      let calls = 0;
      await expect(
        manager.writeFile('abc123', '/tmp/private-transfer/chunk-0', 'bundle', {
          assertCurrent() {
            if (++calls > 1) throw new Error('STALE_SOURCE');
          },
        }),
      ).rejects.toThrow('STALE_SOURCE');
      expect(container.putArchive).not.toHaveBeenCalled();
    });
    it('refuses a nonbinary tar chunk before calling Docker', async () => {
      const original = tar.pack;
      const spy = vi.spyOn(tar, 'pack').mockImplementationOnce(() => {
        const pack = original();
        pack.once('data', () => pack.emit('data', { unexpected: true }));
        return pack;
      });
      try {
        await expect(manager.writeFile('abc123', '/workspace/report.md', 'Facts')).rejects.toThrow(
          'archive-nonbinary-chunk',
        );
        expect(container.putArchive).not.toHaveBeenCalled();
      } finally {
        spy.mockRestore();
      }
    });
    it('lands a protected file with its mode and owner from the archive, without exec', async () => {
      // CapDrop=ALL leaves root without CAP_CHOWN/CAP_FOWNER, so ownership and mode must come from
      // the extraction itself rather than a follow-up chown/chmod.
      await manager.writeFile('abc123', '/run/autopod/nuget-endpoints', 'secret', { mode: 0o400 });

      const [tarBuffer] = container.putArchive.mock.calls[0] ?? [];
      const headers = await readTarHeaders(tarBuffer as Buffer);
      expect(headers.find((h) => h.name === 'run/autopod/nuget-endpoints')).toMatchObject({
        mode: 0o400,
        uid: 1000,
        gid: 1000,
      });
      expect(container.exec).not.toHaveBeenCalled();
    });

    it('defaults unprotected files to 0644', async () => {
      await manager.writeFile('abc123', '/workspace/notes.md', 'x');

      const [tarBuffer] = container.putArchive.mock.calls[0] ?? [];
      const headers = await readTarHeaders(tarBuffer as Buffer);
      expect(headers.find((h) => h.name === 'workspace/notes.md')?.mode).toBe(0o644);
    });

    it('puts a tar archive to the container root', async () => {
      await manager.writeFile('abc123', '/workspace/CLAUDE.md', '# Hello');

      expect(container.putArchive).toHaveBeenCalledTimes(1);
      const call0 = container.putArchive.mock.calls[0];
      expect(call0).toBeDefined();
      const [tarBuffer, options] = call0 ?? [];
      expect(tarBuffer).toBeInstanceOf(Buffer);
      expect(options).toEqual({ path: '/' });
    });

    it('strips leading slash from file path for tar entry', async () => {
      await manager.writeFile('abc123', '/etc/config.json', '{}');

      // The tar buffer should contain the entry at 'etc/config.json' (no leading slash)
      const [tarBuffer] = container.putArchive.mock.calls[0] ?? [];
      expect(tarBuffer.length).toBeGreaterThan(0);
    });

    it('handles paths without leading slash', async () => {
      await manager.writeFile('abc123', 'relative/path.txt', 'content');

      expect(container.putArchive).toHaveBeenCalledTimes(1);
    });

    it('does not include top-level system dirs (e.g. /tmp) as tar entries', async () => {
      // Regression: emitting a `tmp` directory entry overwrites /tmp's 1777
      // sticky permissions with autopod:1000 0755, breaking root writes inside
      // the container (CapDrop=ALL removes CAP_DAC_OVERRIDE) — which made the
      // firewall script fail at `cat > /tmp/dnsmasq-firewall.conf`.
      await manager.writeFile('abc123', '/tmp/firewall.sh', '#!/bin/sh\n');

      const [tarBuffer] = container.putArchive.mock.calls[0] ?? [];
      const entries = await readTarEntries(tarBuffer as Buffer);
      expect(entries).toEqual([{ name: 'tmp/firewall.sh', type: 'file' }]);
    });

    it('still emits autopod-owned entries for non-system top-level dirs', async () => {
      // /workspace is created by the Dockerfile as root — without an explicit
      // dir entry the autopod user cannot write into it.
      await manager.writeFile('abc123', '/workspace/sub/foo.txt', 'x');

      const [tarBuffer] = container.putArchive.mock.calls[0] ?? [];
      const entries = await readTarEntries(tarBuffer as Buffer);
      expect(entries).toEqual([
        { name: 'workspace', type: 'directory' },
        { name: 'workspace/sub', type: 'directory' },
        { name: 'workspace/sub/foo.txt', type: 'file' },
      ]);
    });

    it('emits subdir entries under system dirs but skips the system dir itself', async () => {
      // For /run/autopod/agent-shim.sh: skip `run` (system dir, owned by root)
      // but emit `run/autopod` as autopod-owned so files can be written there.
      await manager.writeFile('abc123', '/run/autopod/agent-shim.sh', '#!/bin/sh\n');

      const [tarBuffer] = container.putArchive.mock.calls[0] ?? [];
      const entries = await readTarEntries(tarBuffer as Buffer);
      expect(entries).toEqual([
        { name: 'run/autopod', type: 'directory' },
        { name: 'run/autopod/agent-shim.sh', type: 'file' },
      ]);
    });
  });

  // ─── readFile() ─────────────────────────────────────────

  describe('readFile()', () => {
    it('extracts file content from tar archive stream', async () => {
      // Create a tar archive containing a single file
      const tarStream = await createTarStream('test.txt', 'file content here');
      container.getArchive.mockResolvedValue(tarStream);

      const content = await manager.readFile('abc123', '/workspace/test.txt');
      expect(content).toBe('file content here');
    });

    it('propagates errors from getArchive', async () => {
      container.getArchive.mockRejectedValue(new Error('file not found'));

      await expect(manager.readFile('abc123', '/nonexistent')).rejects.toThrow('file not found');
    });
  });

  describe('exportPathArchive() / importPathArchive()', () => {
    let dir: string;
    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), 'archive-export-'));
    });
    afterEach(() => {
      rmSync(dir, { recursive: true, force: true });
    });

    it('streams the archive to a host file with its size and sha256', async () => {
      const payload = Buffer.from('a'.repeat(5000));
      const stream = new PassThrough();
      stream.end(payload);
      container.getArchive.mockResolvedValue(stream);
      const file = join(dir, 'out.tar');
      const result = await manager.exportPathArchive('abc123', '/workspace/node_modules', file, {
        maxBytes: 10_000,
        timeoutMs: 5_000,
      });
      expect(container.getArchive).toHaveBeenCalledWith({ path: '/workspace/node_modules' });
      expect(result.bytes).toBe(5000);
      expect(result.sha256).toBe(
        (await import('node:crypto')).createHash('sha256').update(payload).digest('hex'),
      );
      expect(readFileSync(file)).toEqual(payload);
      expect((await import('node:fs')).statSync(file).mode & 0o777).toBe(0o600);
    });

    it('rejects an archive above the byte limit', async () => {
      const stream = new PassThrough();
      stream.end(Buffer.alloc(2048));
      container.getArchive.mockResolvedValue(stream);
      await expect(
        manager.exportPathArchive('abc123', '/workspace/node_modules', join(dir, 'big.tar'), {
          maxBytes: 1024,
          timeoutMs: 5_000,
        }),
      ).rejects.toThrow('byte limit');
    });

    it('rejects an export that exceeds its time bound', async () => {
      container.getArchive.mockResolvedValue(new PassThrough());
      await expect(
        manager.exportPathArchive('abc123', '/workspace/node_modules', join(dir, 'slow.tar'), {
          maxBytes: 1024,
          timeoutMs: 50,
        }),
      ).rejects.toThrow('timed out');
    });

    it('streams a host archive into the container directory', async () => {
      const file = join(dir, 'in.tar');
      writeFileSync(file, 'tar-bytes');
      let received = '';
      container.putArchive.mockImplementation(async (source: NodeJS.ReadableStream) => {
        for await (const chunk of source) received += chunk.toString();
      });
      await manager.importPathArchive('abc123', file, '/workspace/packages/a', {
        timeoutMs: 5_000,
      });
      expect(container.putArchive).toHaveBeenCalledWith(expect.anything(), {
        path: '/workspace/packages/a',
      });
      expect(received).toBe('tar-bytes');
    });
  });

  describe('extractDirectoryFromContainer()', () => {
    let hostPath: string;

    beforeEach(() => {
      hostPath = mkdtempSync(join(tmpdir(), 'autopod-extract-test-'));
    });

    afterEach(() => {
      rmSync(hostPath, { recursive: true, force: true });
    });

    it.each([
      'abort',
      'supersede',
    ] as const)('keeps current files if a Docker archive loses ownership by %s', async (reason) => {
      writeFileSync(join(hostPath, 'file.txt'), 'current history');
      const archive = new PassThrough();
      container.getArchive.mockResolvedValue(archive);
      const controller = new AbortController();
      let current = true;
      const extraction = manager.extractDirectoryFromContainer(
        'abc123',
        '/workspace',
        hostPath,
        undefined,
        {
          signal: controller.signal,
          assertCurrent() {
            if (!current) throw new Error('superseded extraction');
          },
        },
      );
      await vi.waitFor(() => expect(archive.listenerCount('data')).toBeGreaterThan(0));
      if (reason === 'abort') controller.abort(new Error('aborted extraction'));
      else current = false;
      const contents = await createTarStreamFromEntries([['workspace/file.txt', 'late history']]);
      contents.pipe(archive);
      await expect(extraction).rejects.toThrow(/aborted extraction|superseded extraction/);
      expect(readFileSync(join(hostPath, 'file.txt'), 'utf-8')).toBe('current history');
    });

    it('extracts through a staging directory, preserves excludes, and deletes stale files after extraction', async () => {
      mkdirSync(join(hostPath, '.git'), { recursive: true });
      writeFileSync(join(hostPath, '.git', 'HEAD'), 'ref: refs/heads/test\n');
      writeFileSync(join(hostPath, 'stale.txt'), 'old');
      mkdirSync(join(hostPath, 'dir'), { recursive: true });
      writeFileSync(join(hostPath, 'dir', 'stale-nested.txt'), 'old');

      container.getArchive.mockResolvedValue(
        await createTarStreamFromEntries([
          ['workspace/file.txt', 'new'],
          ['workspace/dir/fresh.txt', 'fresh'],
          ['workspace/.git/HEAD', 'container git should be ignored'],
        ]),
      );

      await manager.extractDirectoryFromContainer('abc123', '/workspace', hostPath, ['.git']);

      expect(readFileSync(join(hostPath, 'file.txt'), 'utf-8')).toBe('new');
      expect(readFileSync(join(hostPath, 'dir', 'fresh.txt'), 'utf-8')).toBe('fresh');
      expect(readFileSync(join(hostPath, '.git', 'HEAD'), 'utf-8')).toBe('ref: refs/heads/test\n');
      expect(existsSync(join(hostPath, 'stale.txt'))).toBe(false);
      expect(existsSync(join(hostPath, 'dir', 'stale-nested.txt'))).toBe(false);
      expect(readdirAutopodStaging(hostPath)).toEqual([]);
    });

    it('skips nested excluded directories and preserves archive link entries', async () => {
      mkdirSync(join(hostPath, 'Client', 'node_modules'), { recursive: true });
      writeFileSync(join(hostPath, 'Client', 'node_modules', 'keep.txt'), 'cached');

      container.getArchive.mockResolvedValue(
        await createTarStreamWithHeaders([
          { name: 'workspace/Client/src/app.ts', content: 'new' },
          { name: 'workspace/Client/node_modules/pkg/index.js', content: 'ignored' },
          {
            name: 'workspace/bin/runner-hard',
            type: 'link',
            linkname: 'workspace/tools/runner.js',
          },
          { name: 'workspace/tools/runner.js', content: 'runner' },
          { name: 'workspace/bin/runner', type: 'symlink', linkname: '../tools/runner.js' },
        ]),
      );

      await manager.extractDirectoryFromContainer('abc123', '/workspace', hostPath, [
        '.git',
        'node_modules',
      ]);

      expect(readFileSync(join(hostPath, 'Client', 'src', 'app.ts'), 'utf-8')).toBe('new');
      expect(readFileSync(join(hostPath, 'Client', 'node_modules', 'keep.txt'), 'utf-8')).toBe(
        'cached',
      );
      expect(existsSync(join(hostPath, 'Client', 'node_modules', 'pkg'))).toBe(false);
      expect(readFileSync(join(hostPath, 'bin', 'runner-hard'), 'utf-8')).toBe('runner');
      expect(lstatSync(join(hostPath, 'bin', 'runner')).isSymbolicLink()).toBe(true);
      expect(readlinkSync(join(hostPath, 'bin', 'runner'))).toBe('../tools/runner.js');
      expect(readdirAutopodStaging(hostPath)).toEqual([]);
    });

    it('leaves the host directory untouched when archive extraction cannot start', async () => {
      writeFileSync(join(hostPath, 'existing.txt'), 'keep me');
      container.getArchive.mockRejectedValue(new Error('docker socket unavailable'));

      await expect(
        manager.extractDirectoryFromContainer('abc123', '/workspace', hostPath, ['.git']),
      ).rejects.toThrow('docker socket unavailable');

      expect(readFileSync(join(hostPath, 'existing.txt'), 'utf-8')).toBe('keep me');
      expect(readdirAutopodStaging(hostPath)).toEqual([]);
    });
  });

  // ─── execInContainer() ──────────────────────────────────

  describe('execInContainer()', () => {
    it.each([
      'execInContainer',
      'execStreaming',
    ] as const)('refuses %s start when authority is revoked during delayed exec creation', async (method) => {
      let release = () => {};
      let current = true;
      const mockExec = {
        id: 'synthetic-exec',
        start: vi.fn(),
        inspect: vi.fn(),
      };
      container.exec.mockImplementationOnce(async () => {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return mockExec;
      });
      const assertCurrent = vi.fn(() => {
        if (!current) throw new Error('Synthetic authority revoked');
      });
      const created = vi.fn();
      const pending = manager[method]('synthetic-container', ['true'], {
        assertCurrent,
        onProcessCreated: created,
      });
      const rejected = expect(pending).rejects.toThrow('Synthetic authority revoked');
      expect(container.exec).toHaveBeenCalledTimes(1);
      expect(assertCurrent).toHaveBeenCalledTimes(1);
      current = false;
      release();
      await rejected;
      expect(assertCurrent).toHaveBeenCalledTimes(2);
      expect(mockExec.start).not.toHaveBeenCalled();
      expect(mockExec.inspect).not.toHaveBeenCalled();
    });

    it.each([
      'execInContainer',
      'execStreaming',
    ] as const)('refuses stale %s authority before exec creation', async (method) => {
      await expect(
        manager[method]('synthetic-container', ['true'], {
          assertCurrent: () => {
            throw new Error('Synthetic authority revoked');
          },
        }),
      ).rejects.toThrow('Synthetic authority revoked');
      expect(container.exec).not.toHaveBeenCalled();
    });

    it('retains normal buffered dispatch and observed exit with unchanged authority', async () => {
      const { exec } = createMockExec(0);
      container.exec.mockResolvedValueOnce(exec);
      const assertCurrent = vi.fn();
      await expect(
        manager.execInContainer('synthetic-container', ['true'], { assertCurrent }),
      ).resolves.toEqual({ stdout: '', stderr: '', exitCode: 0 });
      expect(assertCurrent).toHaveBeenCalledTimes(2);
      expect(exec.start).toHaveBeenCalledExactlyOnceWith({ hijack: true, stdin: false });
      expect(exec.inspect).toHaveBeenCalledOnce();
    });

    it('executes command and returns output', async () => {
      const muxStream = createMockMuxStream('hello world', '');
      const mockExec = {
        start: vi.fn().mockResolvedValue(muxStream),
        inspect: vi.fn().mockResolvedValue({ Running: false, ExitCode: 0 }),
      };
      container.exec.mockResolvedValue(mockExec);

      const result = await manager.execInContainer('abc123', ['echo', 'hello world']);

      expect(result.stdout).toBe('hello world');
      expect(result.exitCode).toBe(0);
    });

    it('preserves buffered timeout and partial output without claiming command exit', async () => {
      const stream = Object.assign(new PassThrough(), { _mockStdout: 'test runner started' });
      const exec = { start: vi.fn().mockResolvedValue(stream), inspect: vi.fn() };
      container.exec.mockResolvedValue(exec);
      await expect(
        manager.execInContainer('abc123', ['test-runner'], { timeout: 10 }),
      ).rejects.toMatchObject({
        code: 'EXEC_EXIT_UNVERIFIED',
        execution: { cause: 'timeout', timeoutMs: 10, cleanup: 'unverified' },
        partialOutput: 'test runner started',
      });
      expect(stream.destroyed).toBe(true);
      expect(exec.inspect).not.toHaveBeenCalled();
      expect(container.stop).not.toHaveBeenCalled();
    });

    it.each([
      'reaped owned tree',
      'foreign exec',
      'failed cleanup',
      'already stopped',
      'still running',
    ] as const)('preserves Docker validation timeout evidence: %s', async (scenario) => {
      const id = 'a'.repeat(64);
      const execId = 'b'.repeat(64);
      const stream = Object.assign(new PassThrough(), { _mockStdout: 'fixture failure' });
      const inspect = vi
        .fn()
        .mockResolvedValue({
          ID: execId,
          ContainerID: id,
          Running: false,
          ExitCode: 143,
        })
        .mockResolvedValueOnce({
          ID: scenario === 'foreign exec' ? 'c'.repeat(64) : execId,
          ContainerID: id,
          Running: scenario !== 'already stopped',
          ExitCode: scenario === 'already stopped' ? 7 : null,
        });
      if (scenario === 'still running')
        inspect.mockResolvedValue({
          ID: execId,
          ContainerID: id,
          Running: true,
          ExitCode: null,
        });
      const exec = { id: execId, start: vi.fn().mockResolvedValue(stream), inspect };
      container.exec
        .mockResolvedValueOnce(exec)
        .mockImplementationOnce(
          async () => createMockExec(scenario === 'failed cleanup' ? 1 : 0).exec,
        );
      const run = manager.execInContainer(id, ['npm', 'run', 'verify'], {
        superviseDockerTest: true,
        timeout: 10,
      });
      const observed =
        scenario === 'already stopped'
          ? 7
          : scenario === 'reaped owned tree' || scenario === 'failed cleanup'
            ? 143
            : undefined;
      await expect(run).rejects.toMatchObject({
        code: observed === undefined ? 'EXEC_EXIT_UNVERIFIED' : 'EXEC_INTERRUPTED',
        execution: {
          cause: 'timeout',
          timeoutMs: 10,
          cleanup: scenario === 'failed cleanup' ? 'failed' : 'unverified',
          observedExitCode: observed,
        },
        partialOutput: 'fixture failure',
      });
      expect(container.exec.mock.calls[0]?.[0].Cmd).toEqual([
        'setsid',
        '-w',
        'sh',
        '-c',
        expect.stringContaining('/proc/$$/stat'),
        'autopod-validation-test',
        expect.stringMatching(/autopod-validation-test-/),
        'npm',
        'run',
        'verify',
      ]);
      if (scenario === 'foreign exec' || scenario === 'already stopped') {
        expect(container.exec).toHaveBeenCalledOnce();
      } else {
        expect(container.exec).toHaveBeenCalledTimes(2);
        expect(container.exec.mock.calls[1]?.[0].Cmd).toEqual([
          'sh',
          '-c',
          expect.stringContaining('owned_leader || exit 1'),
        ]);
      }
      expect(container.stop).not.toHaveBeenCalled();
    });

    it('bounds combined buffered output without claiming remote termination', async () => {
      const muxStream = createMockMuxStream('hello', 'world');
      const mockExec = { start: vi.fn().mockResolvedValue(muxStream), inspect: vi.fn() };
      container.exec.mockResolvedValue(mockExec);
      await expect(
        manager.execInContainer('abc123', ['fixed-probe'], { maxOutputBytes: 9 }),
      ).rejects.toMatchObject({ code: 'EXEC_OUTPUT_LIMIT' });
      expect(mockExec.inspect).not.toHaveBeenCalled();
      expect(container.stop).not.toHaveBeenCalled();
    });

    it('accepts bounded output exactly at its byte limit', async () => {
      const muxStream = createMockMuxStream('hello', 'world');
      const mockExec = {
        start: vi.fn().mockResolvedValue(muxStream),
        inspect: vi.fn().mockResolvedValue({ Running: false, ExitCode: 0 }),
      };
      container.exec.mockResolvedValue(mockExec);
      await expect(
        manager.execInContainer('abc123', ['fixed-probe'], { maxOutputBytes: 10 }),
      ).resolves.toEqual({ stdout: 'hello', stderr: 'world', exitCode: 0 });
    });

    it('passes cwd option as WorkingDir', async () => {
      const muxStream = createMockMuxStream();
      const mockExec = {
        start: vi.fn().mockResolvedValue(muxStream),
        inspect: vi.fn().mockResolvedValue({ Running: false, ExitCode: 0 }),
      };
      container.exec.mockResolvedValue(mockExec);

      await manager.execInContainer('abc123', ['ls'], { cwd: '/workspace/src' });

      expect(container.exec).toHaveBeenCalledWith(
        expect.objectContaining({ WorkingDir: '/workspace/src' }),
      );
    });

    it('passes env option as Env array of KEY=VALUE strings', async () => {
      const muxStream = createMockMuxStream();
      const mockExec = {
        start: vi.fn().mockResolvedValue(muxStream),
        inspect: vi.fn().mockResolvedValue({ Running: false, ExitCode: 0 }),
      };
      container.exec.mockResolvedValue(mockExec);

      await manager.execInContainer('abc123', ['env'], {
        env: {
          VSS_NUGET_EXTERNAL_FEED_ENDPOINTS: '{"endpointCredentials":[]}',
          OTHER_VAR: 'value',
        },
      });

      expect(container.exec).toHaveBeenCalledWith(
        expect.objectContaining({
          Env: expect.arrayContaining([
            'VSS_NUGET_EXTERNAL_FEED_ENDPOINTS={"endpointCredentials":[]}',
            'OTHER_VAR=value',
          ]),
        }),
      );
    });

    it('does not include Env field when env option is omitted', async () => {
      const muxStream = createMockMuxStream();
      const mockExec = {
        start: vi.fn().mockResolvedValue(muxStream),
        inspect: vi.fn().mockResolvedValue({ Running: false, ExitCode: 0 }),
      };
      container.exec.mockResolvedValue(mockExec);

      await manager.execInContainer('abc123', ['ls']);

      const call = container.exec.mock.calls[0][0];
      expect(call).not.toHaveProperty('Env');
    });

    it('returns exit code from exec inspection', async () => {
      const muxStream = createMockMuxStream('', 'error occurred');
      const mockExec = {
        start: vi.fn().mockResolvedValue(muxStream),
        inspect: vi.fn().mockResolvedValue({ Running: false, ExitCode: 1 }),
      };
      container.exec.mockResolvedValue(mockExec);

      const result = await manager.execInContainer('abc123', ['false']);

      expect(result.exitCode).toBe(1);
      expect(result.stderr).toBe('error occurred');
    });

    it('does not authorize buffered success while the exec inspection still reports running', async () => {
      const muxStream = createMockMuxStream();
      container.exec.mockResolvedValue({
        start: vi.fn().mockResolvedValue(muxStream),
        inspect: vi.fn().mockResolvedValue({ Running: true, ExitCode: 0 }),
      });
      const result = await manager.execInContainer('abc123', ['termination-proof']);
      expect(result.exitCode).not.toBe(0);
    });

    it.each([
      { Running: true, ExitCode: 0 },
      { Running: false, ExitCode: null },
      { Running: false, ExitCode: -1 },
      { Running: false, ExitCode: '0' },
      { ExitCode: 0 },
    ])('strict buffered execution refuses an unobserved exit: %j', async (inspection) => {
      const muxStream = createMockMuxStream();
      container.exec.mockResolvedValue({
        id: 'strict-exec',
        start: vi.fn().mockResolvedValue(muxStream),
        inspect: vi.fn().mockResolvedValue(inspection),
      });
      await expect(
        manager.execInContainer('abc123', ['proof'], { requireObservedExit: true }),
      ).rejects.toMatchObject({ code: 'EXEC_EXIT_UNVERIFIED' });
      expect(container.stop).not.toHaveBeenCalled();
    });

    it.each([
      0, 1, 124,
    ])('strict buffered execution preserves observed exit %s', async (exitCode) => {
      const { exec } = createMockExec(exitCode);
      container.exec.mockResolvedValue(exec);
      await expect(
        manager.execInContainer('abc123', ['proof'], { requireObservedExit: true }),
      ).resolves.toMatchObject({ exitCode });
    });

    // #665: the hijacked attach stream can end before Docker records the exec's
    // exit. Reading that window as "exit 1" turned a passing command into a failure.
    it.each([
      false,
      true,
    ])('reads the exit Docker records after the attach stream ends (strict=%s)', async (strict) => {
      const output = 'checked 273 Markdown files: 0 problem(s)\n';
      const inspect = vi
        .fn()
        .mockResolvedValueOnce({ Running: true, ExitCode: null })
        .mockResolvedValueOnce({ Running: false, ExitCode: 0 });
      container.exec.mockResolvedValue({
        id: 'race-exec',
        start: vi.fn().mockResolvedValue(createMockMuxStream(output, '')),
        inspect,
      });
      const result = await manager.execInContainer(
        'abc123',
        ['sh', '-c', 'python3 scripts/check_docs.py'],
        strict ? { requireObservedExit: true } : undefined,
      );
      expect(result).toEqual({ stdout: output, stderr: '', exitCode: 0 });
      expect(inspect).toHaveBeenCalledTimes(2);
    });

    it('reports the raw exec end status when strict execution never observes an exit', async () => {
      container.exec.mockResolvedValue({
        id: 'still-running-exec',
        start: vi.fn().mockResolvedValue(createMockMuxStream('done\n', '')),
        inspect: vi.fn().mockResolvedValue({ Running: true, ExitCode: null, Pid: 4242 }),
      });
      const rejection = await manager
        .execInContainer('abc123', ['proof'], { requireObservedExit: true })
        .then(
          () => null,
          (error: unknown) => error,
        );
      expect(rejection).toMatchObject({ code: 'EXEC_EXIT_UNVERIFIED' });
      const message = (rejection as Error).message;
      expect(message).toContain('still-running-exec');
      expect(message).toContain('"streamEnded":true');
      expect(message).toContain('"Running":true');
      expect(message).toContain('"ExitCode":null');
      expect(message).toContain('"Pid":4242');
    });

    it('defaults to exit code 1 when ExitCode is null', async () => {
      const muxStream = createMockMuxStream();
      const mockExec = {
        start: vi.fn().mockResolvedValue(muxStream),
        inspect: vi.fn().mockResolvedValue({ Running: false, ExitCode: null }),
      };
      container.exec.mockResolvedValue(mockExec);

      const result = await manager.execInContainer('abc123', ['cmd']);
      expect(result.exitCode).toBe(1);
    });

    it('redacts long args in Exec completed debug log', async () => {
      const bigStr = 'X'.repeat(50_000);
      const debugSpy = vi.spyOn(logger, 'debug');

      const muxStream = createMockMuxStream();
      const mockExec = {
        start: vi.fn().mockResolvedValue(muxStream),
        inspect: vi.fn().mockResolvedValue({ Running: false, ExitCode: 0 }),
      };
      container.exec.mockResolvedValue(mockExec);

      const cmd = ['/run/autopod/agent-shim.sh', 'claude', '--flag', bigStr];
      await manager.execInContainer('abc123', cmd);

      const logCall = debugSpy.mock.calls.find((c) => c[1] === 'Exec completed');
      expect(logCall).toBeDefined();
      const logObj = logCall?.[0] as Record<string, unknown>;
      const loggedCommand = logObj.command as string[];
      expect(loggedCommand[3]).toBe('<arg: 50000 bytes>');
      expect(loggedCommand[0]).toBe('/run/autopod/agent-shim.sh');
      expect(loggedCommand[1]).toBe('claude');
      expect(loggedCommand[2]).toBe('--flag');
    });
  });

  // ─── execStreaming() ────────────────────────────────────

  describe('execStreaming()', () => {
    function memoryProbeFixture(exitCode: number, before = '29:115 4 1048576 500000\n') {
      const id = 'a'.repeat(64);
      const state = { Running: true, Pid: 20, StartedAt: 'start-1', OOMKilled: true };
      container.inspect.mockImplementation(async () => ({ Id: id, State: { ...state } }));
      const makeProbe = (output: string, probeId: string) => ({
        id: probeId,
        start: vi.fn(async () => createMockMuxStream(output)),
        inspect: vi.fn().mockResolvedValue({
          ID: probeId,
          ContainerID: id,
          Running: false,
          ExitCode: 0,
        }),
      });
      const baseline = makeProbe(before, 'baseline');
      const after = makeProbe('29:115 5 1048576 900000\n', 'after');
      const mux = new PassThrough();
      const worker = {
        id: 'worker',
        start: vi.fn(async () => mux),
        inspect: vi.fn().mockResolvedValue({
          ID: 'worker',
          ContainerID: id,
          Running: false,
          ExitCode: exitCode,
        }),
      };
      const isCurrent = vi.fn(() => true);
      container.exec.mockImplementation(async ({ Cmd }: { Cmd: string[] }) => {
        if (Cmd[0] === 'setsid') return worker;
        return worker.start.mock.calls.length ? after : baseline;
      });
      return {
        id,
        state,
        baseline,
        after,
        worker,
        isCurrent,
        launch: () =>
          manager.execStreaming(id, ['codex'], {
            isDockerWorkerObservationCurrent: isCurrent,
          }),
        finish: () => {
          mux.resume();
          mux.end();
        },
      };
    }

    it('observes a new local OOM kill at wrapper exit 9 after explicit opt-in', async () => {
      const f = memoryProbeFixture(9);
      const result = await f.launch();
      expect(f.baseline.start).toHaveBeenCalledOnce();
      expect(f.after.start).not.toHaveBeenCalled();
      expect(await result.observeUnexpectedExit?.()).toBeUndefined();
      f.finish();
      await expect(result.exitCode).resolves.toBe(9);
      expect(f.after.start).not.toHaveBeenCalled();
      expect(await result.observeUnexpectedExit?.()).toEqual({
        oomKillDelta: 1,
        allocatedMemoryBytes: 1048576,
        lifetimePeakBytes: 900000,
      });
      expect(container.exec.mock.calls[1]?.[0]).toMatchObject({
        Cmd: ['/bin/sh', '-c', expect.stringContaining('memory.events.local')],
        AttachStdout: true,
        AttachStderr: true,
      });
    });

    it('reports zero delta independently of an exit 137 and stale OOMKilled flag', async () => {
      const f = memoryProbeFixture(137, '29:115 5 max -\n');
      const result = await f.launch();
      f.finish();
      await expect(result.exitCode).resolves.toBe(137);
      expect(await result.observeUnexpectedExit?.()).toMatchObject({ oomKillDelta: 0 });
    });

    it.each([
      'unsupported',
      'reset',
      'cgroup changed',
      'timeout',
    ] as const)('keeps OOM evidence unavailable when the sample is %s', async (kind) => {
      const f = memoryProbeFixture(137, kind === 'unsupported' ? '' : undefined);
      if (kind === 'reset')
        f.after.start.mockImplementation(async () => createMockMuxStream('29:115 0 max -\n'));
      if (kind === 'cgroup changed')
        f.after.start.mockImplementation(async () => createMockMuxStream('29:116 8 max -\n'));
      const result = await f.launch();
      let releaseProbe: (() => void) | undefined;
      if (kind === 'timeout')
        container.exec.mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              releaseProbe = () => resolve(f.after);
            }),
        );
      f.finish();
      await expect(result.exitCode).resolves.toBe(137);
      expect(await result.observeUnexpectedExit?.()).toBeUndefined();
      if (kind === 'timeout') {
        expect(releaseProbe).toEqual(expect.any(Function));
        releaseProbe?.();
        await Promise.resolve();
        expect(f.after.start).not.toHaveBeenCalled();
      }
    });

    it.each([
      'superseded',
      'restarted',
      'stopped',
      'wrong exec',
      'success',
      'kill',
    ] as const)('skips post-exit probing for %s', async (kind) => {
      const f = memoryProbeFixture(kind === 'success' ? 0 : 9);
      if (kind === 'wrong exec')
        f.worker.inspect.mockResolvedValue({
          ID: 'different-exec',
          ContainerID: f.id,
          Running: false,
          ExitCode: 9,
        });
      const result = await f.launch();
      if (kind === 'kill') {
        vi.spyOn(manager, 'execInContainer').mockResolvedValue({
          stdout: '',
          stderr: '',
          exitCode: 0,
        });
        await result.kill();
      } else {
        f.finish();
      }
      await result.exitCode;
      if (kind === 'superseded') f.isCurrent.mockReturnValue(false);
      if (kind === 'restarted') f.state.StartedAt = 'start-2';
      if (kind === 'stopped') f.state.Running = false;
      expect(await result.observeUnexpectedExit?.()).toBeUndefined();
      expect(f.after.start).not.toHaveBeenCalled();
    });

    it('checks run ownership again between probe creation and start', async () => {
      const f = memoryProbeFixture(9);
      const result = await f.launch();
      f.finish();
      await result.exitCode;
      container.exec.mockImplementationOnce(async () => {
        f.isCurrent.mockReturnValue(false);
        return f.after;
      });
      expect(await result.observeUnexpectedExit?.()).toBeUndefined();
      expect(f.after.start).not.toHaveBeenCalled();
    });

    // 'still-running' polls the production exit-observation window (about 2.5 s) in real time.
    it.each(['inspection-failed', 'still-running', 'missing-code'] as const)(
      'does not fabricate an observed streaming exit when %s',
      async (failure) => {
        const muxStream = new PassThrough();
        const inspect = vi.fn();
        if (failure === 'inspection-failed')
          inspect.mockRejectedValue(new Error('transport unavailable'));
        else
          inspect.mockResolvedValue(
            failure === 'still-running'
              ? { Running: true, ExitCode: 0 }
              : { Running: false, ExitCode: null },
          );
        container.exec.mockResolvedValue({ start: vi.fn().mockResolvedValue(muxStream), inspect });
        const result = await manager.execStreaming('abc123', ['cmd']);
        const observed = expect(result.exitCode).rejects.toMatchObject({
          code: 'EXEC_EXIT_UNVERIFIED',
        });
        muxStream.resume();
        muxStream.end();
        await observed;
        if (failure === 'still-running') expect(inspect).toHaveBeenCalledTimes(11);
      },
      INTEGRATION_TEST_TIMEOUT_MS,
    );

    it('observes an exit Docker records shortly after a verified kill closed the transport', async () => {
      const muxStream = new PassThrough();
      const inspect = vi
        .fn()
        .mockResolvedValueOnce({ Running: true, ExitCode: 0 })
        .mockResolvedValueOnce({ Running: true, ExitCode: 0 })
        .mockResolvedValue({ Running: false, ExitCode: 143 });
      container.exec.mockResolvedValue({ start: vi.fn().mockResolvedValue(muxStream), inspect });
      vi.spyOn(manager, 'execInContainer').mockResolvedValue({
        stdout: '',
        stderr: '',
        exitCode: 0,
      });
      const result = await manager.execStreaming('abc123', ['cmd']);
      // Abort and a runtime's forced termination share one in-flight kill.
      await Promise.all([result.kill(), result.kill()]);
      expect(manager.execInContainer).toHaveBeenCalledTimes(1);
      expect(vi.mocked(manager.execInContainer).mock.calls[0]?.[2]).toMatchObject({
        timeout: 15_000,
      });
      await expect(result.exitCode).resolves.toBe(143);
      expect(inspect).toHaveBeenCalledTimes(3);
    });

    it('returns stdout/stderr streams and exit code promise', async () => {
      const muxStream = new PassThrough();
      const mockExec = {
        start: vi.fn().mockResolvedValue(muxStream),
        inspect: vi.fn().mockResolvedValue({ Running: false, ExitCode: 0 }),
      };
      container.exec.mockResolvedValue(mockExec);

      const result = await manager.execStreaming('abc123', ['long-running-cmd']);

      expect(result.stdout).toBeDefined();
      expect(result.stderr).toBeDefined();
      expect(result.exitCode).toBeInstanceOf(Promise);
      expect(typeof result.kill).toBe('function');
      expect(container.exec).toHaveBeenCalledWith(
        expect.objectContaining({ Cmd: expect.arrayContaining(['setsid', '-w']) }),
      );

      // Drain the readable side so 'end' fires when we close the stream
      muxStream.resume();
      muxStream.end();
      const exitCode = await result.exitCode;
      expect(exitCode).toBe(0);
    });

    it('passes env vars as Env list', async () => {
      const muxStream = new PassThrough();
      const mockExec = {
        start: vi.fn().mockResolvedValue(muxStream),
        inspect: vi.fn().mockResolvedValue({ Running: false, ExitCode: 0 }),
      };
      container.exec.mockResolvedValue(mockExec);

      await manager.execStreaming('abc123', ['cmd'], {
        env: { FOO: 'bar', API_KEY: 'secret' },
      });

      expect(container.exec).toHaveBeenCalledWith(
        expect.objectContaining({
          Env: expect.arrayContaining(['FOO=bar', 'API_KEY=secret']),
        }),
      );

      muxStream.end();
    });

    it('redacts long args in Streaming exec started log', async () => {
      const bigStr = 'X'.repeat(50_000);
      const infoSpy = vi.spyOn(logger, 'info');

      const muxStream = new PassThrough();
      const mockExec = {
        start: vi.fn().mockResolvedValue(muxStream),
        inspect: vi.fn().mockResolvedValue({ Running: false, ExitCode: 0 }),
      };
      container.exec.mockResolvedValue(mockExec);

      const cmd = ['/run/autopod/agent-shim.sh', 'claude', '--flag', bigStr];
      await manager.execStreaming('abc123', cmd);

      const logCall = infoSpy.mock.calls.find((c) => c[1] === 'Streaming exec started');
      expect(logCall).toBeDefined();
      const logObj = logCall?.[0] as Record<string, unknown>;
      const loggedCommand = logObj.command as string[];
      expect(loggedCommand[3]).toBe('<arg: 50000 bytes>');
      expect(loggedCommand[0]).toBe('/run/autopod/agent-shim.sh');
      expect(loggedCommand[1]).toBe('claude');
      expect(loggedCommand[2]).toBe('--flag');

      muxStream.end();
    });

    it('does not redact args at or under 1024 chars in Streaming exec started log', async () => {
      const infoSpy = vi.spyOn(logger, 'info');

      const muxStream = new PassThrough();
      const mockExec = {
        start: vi.fn().mockResolvedValue(muxStream),
        inspect: vi.fn().mockResolvedValue({ Running: false, ExitCode: 0 }),
      };
      container.exec.mockResolvedValue(mockExec);

      const cmd = ['/run/autopod/agent-shim.sh', 'claude', '--flag', 'short-value'];
      await manager.execStreaming('abc123', cmd);

      const logCall = infoSpy.mock.calls.find((c) => c[1] === 'Streaming exec started');
      expect(logCall).toBeDefined();
      const logObj = logCall?.[0] as Record<string, unknown>;
      expect(logObj.command).toEqual(cmd);

      muxStream.end();
    });

    it('kill() terminates the remote exec process before destroying the mux stream', async () => {
      const muxStream = new PassThrough();
      const mockExec = {
        start: vi.fn().mockResolvedValue(muxStream),
        inspect: vi.fn().mockResolvedValue({ Running: false, ExitCode: 1 }),
      };
      container.exec.mockResolvedValue(mockExec);
      const terminate = vi
        .spyOn(manager, 'execInContainer')
        .mockResolvedValue({ stdout: '', stderr: '', exitCode: 0 });

      const result = await manager.execStreaming('abc123', ['cmd']);
      await result.kill();

      const terminateCommand = vi.mocked(terminate).mock.calls[0]?.[1][2] ?? '';
      expect(terminateCommand).toMatch(/\.autopod-stream-exec-[a-f0-9-]{36}\.pid/);
      expect(terminateCommand).toContain('kill -TERM -"$pid"');
      expect(terminateCommand).toContain('kill -KILL -"$pid"');
      expect(terminateCommand).toContain('IFS= read -r stat');
      expect(terminateCommand).toContain('tree_alive && exit 1');
      expect(muxStream.destroyed).toBe(true);
    });

    it('rejects kill when a child survives process-group termination', async () => {
      const muxStream = new PassThrough();
      const mockExec = {
        start: vi.fn().mockResolvedValue(muxStream),
        inspect: vi.fn().mockResolvedValue({ Running: false, ExitCode: 1 }),
      };
      container.exec.mockResolvedValue(mockExec);
      vi.spyOn(manager, 'execInContainer').mockResolvedValue({
        stdout: '',
        stderr: '',
        exitCode: 1,
      });

      const result = await manager.execStreaming('abc123', ['cmd']);

      await expect(result.kill()).rejects.toThrow(/termination was not verified/);
      expect(muxStream.destroyed).toBe(true);
    });

    // Waits for the production TERM grace before KILL on real processes (about 2.5 s).
    it.skipIf(process.platform !== 'linux')(
      'terminates a surviving child in the dedicated streaming process group',
      async () => {
        const testDir = mkdtempSync(join(tmpdir(), 'autopod-stream-kill-'));
        const pidPath = join(testDir, 'group.pid');
        const childPath = join(testDir, 'child.pid');
        const group = spawn(
          'setsid',
          [
            '-w',
            'sh',
            '-c',
            `echo $$ > ${pidPath}; sh -c 'trap "" TERM; while :; do sleep 1; done' & echo $! > ${childPath}; wait`,
          ],
          { stdio: 'ignore' },
        );

        try {
          for (let i = 0; i < 50 && !existsSync(childPath); i++) {
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
          const childPid = Number(readFileSync(childPath, 'utf8'));
          expect(childPid).toBeGreaterThan(0);

          execFileSync('sh', ['-c', terminateStreamingProcessGroupScript(pidPath)], {
            timeout: STREAMING_TERMINATION_TIMEOUT_MS,
          });

          let childRunnable = true;
          for (let i = 0; i < 50 && childRunnable; i++) {
            try {
              const stat = readFileSync(`/proc/${childPid}/stat`, 'utf8');
              const state = stat.slice(stat.lastIndexOf(') ') + 2).split(' ')[0];
              childRunnable = state !== 'Z';
              if (childRunnable) await new Promise((resolve) => setTimeout(resolve, 10));
            } catch {
              childRunnable = false;
            }
          }
          expect(childRunnable).toBe(false);
        } finally {
          group.kill('SIGKILL');
          rmSync(testDir, { recursive: true, force: true });
        }
      },
      STREAMING_TERMINATION_TIMEOUT_MS + 5_000,
    );

    // Waits for the production TERM grace before KILL on real processes (about 2.5 s).
    it.skipIf(process.platform !== 'linux')(
      'terminates a detached background descendant that keeps the CLI alive (broad-earthworm)',
      async () => {
        // Claude's Bash tool detaches `run_in_background` commands into their
        // own session, so they escape the exec's process group. The CLI then
        // waits on that child and never exits after its final result.
        const testDir = mkdtempSync(join(tmpdir(), 'autopod-stream-tree-'));
        const pidPath = join(testDir, 'group.pid');
        const childPath = join(testDir, 'child.pid');
        const grandchildPath = join(testDir, 'grandchild.pid');
        const childScript = join(testDir, 'child.sh');
        const grandchildScript = join(testDir, 'grandchild.sh');
        writeFileSync(
          grandchildScript,
          `trap "" TERM; echo $$ > ${grandchildPath}; while :; do sleep 1; done\n`,
        );
        writeFileSync(
          childScript,
          `trap "" TERM; sh ${grandchildScript} & while :; do sleep 1; done\n`,
        );
        const group = spawn(
          'setsid',
          [
            '-w',
            'sh',
            '-c',
            `echo $$ > ${pidPath}; setsid sh ${childScript} & echo $! > ${childPath}; wait`,
          ],
          { stdio: 'ignore' },
        );
        const runnable = (pid: number) => {
          try {
            const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
            return stat.slice(stat.lastIndexOf(') ') + 2).split(' ')[0] !== 'Z';
          } catch {
            return false;
          }
        };
        let childPid = 0;
        let grandchildPid = 0;
        try {
          for (let i = 0; i < 100 && !existsSync(grandchildPath); i++) {
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
          childPid = Number(readFileSync(childPath, 'utf8'));
          grandchildPid = Number(readFileSync(grandchildPath, 'utf8'));
          const leaderPid = Number(readFileSync(pidPath, 'utf8'));
          const session = (pid: number) => {
            const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
            return stat.slice(stat.lastIndexOf(') ') + 2).split(' ')[3];
          };
          // Precondition: the background child escaped the leader's session.
          expect(session(childPid)).not.toBe(String(leaderPid));
          expect(runnable(grandchildPid)).toBe(true);

          execFileSync('sh', ['-c', terminateStreamingProcessGroupScript(pidPath)], {
            timeout: STREAMING_TERMINATION_TIMEOUT_MS,
          });

          expect(runnable(leaderPid)).toBe(false);
          expect(runnable(childPid)).toBe(false);
          expect(runnable(grandchildPid)).toBe(false);
          expect(existsSync(pidPath)).toBe(false);
        } finally {
          group.kill('SIGKILL');
          for (const pid of [childPid, grandchildPid])
            if (pid > 0)
              try {
                process.kill(pid, 'SIGKILL');
              } catch {
                /* already gone */
              }
          rmSync(testDir, { recursive: true, force: true });
        }
      },
      STREAMING_TERMINATION_TIMEOUT_MS + 5_000,
    );

    it('drops late demux output after runtime force-closes output streams', async () => {
      const muxStream = new PassThrough();
      muxStream.resume();
      docker.modem.demuxStream = vi.fn(
        (
          stream: NodeJS.ReadableStream,
          stdoutWriter: NodeJS.WritableStream,
          stderrWriter: NodeJS.WritableStream,
        ) => {
          stream.on('data', (chunk: Buffer) => {
            stdoutWriter.write(chunk);
            stderrWriter.write(chunk);
          });
        },
      );

      const mockExec = {
        start: vi.fn().mockResolvedValue(muxStream),
        inspect: vi.fn().mockResolvedValue({ Running: false, ExitCode: 0 }),
      };
      container.exec.mockResolvedValue(mockExec);

      const result = await manager.execStreaming('abc123', ['cmd']);
      const stdout = result.stdout as PassThrough;
      const stderr = result.stderr as PassThrough;
      const outputErrors: Error[] = [];
      stdout.on('error', (err: Error) => outputErrors.push(err));
      stderr.on('error', (err: Error) => outputErrors.push(err));

      stdout.end();
      stderr.end();
      muxStream.write(Buffer.from('late output frame'));
      await new Promise((resolve) => setImmediate(resolve));

      expect(outputErrors).toEqual([]);

      muxStream.end();
      await expect(result.exitCode).resolves.toBe(0);
    });
  });

  // ─── Full spawn config integration ─────────────────────

  describe('spawn config integration', () => {
    it('wires up a full realistic spawn config', async () => {
      const execObj = createMockExec(0);
      container.exec.mockResolvedValue(execObj.exec);

      await manager.spawn({
        image: 'autopod-node22:latest',
        podId: 'sess-xyz',
        env: {
          POD_ID: 'sess-xyz',
          PORT: '3000',
          ANTHROPIC_API_KEY: 'sk-test',
        },
        ports: [{ container: 3000, host: 45678 }],
        volumes: [{ host: '/tmp/worktrees/sess-xyz', container: '/workspace' }],
        networkName: 'autopod-net',
        firewallScript: '#!/bin/sh\necho "firewall applied"',
      });

      const createCall = docker.createContainer.mock.calls[0]?.[0];

      // Container config
      expect(createCall.Image).toBe('autopod-node22:latest');
      expect(createCall.name).toBe('autopod-sess-xyz');
      expect(createCall.Cmd).toEqual(['sleep', 'infinity']);
      expect(createCall.WorkingDir).toBe('/workspace');

      // Env vars
      expect(createCall.Env).toContain('POD_ID=sess-xyz');
      expect(createCall.Env).toContain('PORT=3000');
      expect(createCall.Env).toContain('ANTHROPIC_API_KEY=sk-test');

      // Port bindings
      expect(createCall.ExposedPorts).toEqual({ '3000/tcp': {} });
      expect(createCall.HostConfig.PortBindings).toEqual({
        '3000/tcp': [{ HostPort: '45678' }],
      });

      // Volume binds
      expect(createCall.HostConfig.Binds).toEqual(['/tmp/worktrees/sess-xyz:/workspace']);

      // Network isolation
      expect(createCall.HostConfig.NetworkMode).toBe('autopod-net');
      expect(createCall.HostConfig.CapAdd).toEqual(['NET_ADMIN', 'SETGID', 'SETUID']);
      expect(createCall.HostConfig.CapDrop).toEqual(['ALL']);
      expect(createCall.HostConfig.SecurityOpt).toEqual(
        expect.arrayContaining(['no-new-privileges:true']),
      );

      // Container was started
      expect(container.start).toHaveBeenCalledTimes(1);

      // Firewall was applied
      expect(container.putArchive).toHaveBeenCalled();
      expect(container.exec).toHaveBeenCalledWith(
        expect.objectContaining({ Cmd: ['sh', '/tmp/firewall.sh'] }),
      );
    });
  });

  // ─── Layer 3: bounded Dockerode calls ───────────────────────
  //
  // Verifies that a wedged daemon (calls that never resolve) cannot pin
  // pod-manager. AUTOPOD_DOCKER_CALL_TIMEOUT_MS is set tiny so the bounded
  // helper fires fast enough for tests to run in-band.

  describe('wedge handling (bounded calls)', () => {
    const originalEnv = process.env.AUTOPOD_DOCKER_CALL_TIMEOUT_MS;

    beforeEach(() => {
      process.env.AUTOPOD_DOCKER_CALL_TIMEOUT_MS = '50';
    });

    afterEach(() => {
      if (originalEnv === undefined) {
        Reflect.deleteProperty(process.env, 'AUTOPOD_DOCKER_CALL_TIMEOUT_MS');
      } else {
        process.env.AUTOPOD_DOCKER_CALL_TIMEOUT_MS = originalEnv;
      }
    });

    it('stop() rejects with timeout instead of hanging when daemon is wedged', async () => {
      container.stop.mockReturnValue(new Promise(() => {})); // never resolves
      const start = Date.now();
      await expect(manager.stop('abc123')).rejects.toThrow(/timed out/);
      expect(Date.now() - start).toBeLessThan(500);
    });

    it('start() rejects with timeout instead of hanging', async () => {
      container.start.mockReturnValue(new Promise(() => {}));
      const start = Date.now();
      await expect(manager.start('abc123')).rejects.toThrow(/timed out/);
      expect(Date.now() - start).toBeLessThan(500);
    });

    it('kill() proceeds to force-remove when stop hangs', async () => {
      container.stop.mockReturnValue(new Promise(() => {})); // wedged
      container.remove.mockResolvedValue(undefined); // remove still works
      const start = Date.now();
      await expect(manager.kill('abc123')).resolves.toBeUndefined();
      expect(container.remove).toHaveBeenCalledWith({ force: true });
      expect(Date.now() - start).toBeLessThan(500);
    });

    it('kill() rejects with timeout when remove also hangs', async () => {
      container.stop.mockReturnValue(new Promise(() => {}));
      container.remove.mockReturnValue(new Promise(() => {}));
      const start = Date.now();
      await expect(manager.kill('abc123')).rejects.toThrow(/timed out/);
      expect(Date.now() - start).toBeLessThan(500);
    });

    it('kill() resolves when remove times out but follow-up inspect reports the container gone', async () => {
      container.remove.mockReturnValue(new Promise(() => {}));
      container.inspect.mockRejectedValue({ statusCode: 404 });

      const start = Date.now();
      await expect(manager.kill('abc123')).resolves.toBeUndefined();
      expect(container.inspect).toHaveBeenCalledTimes(1);
      expect(Date.now() - start).toBeLessThan(500);
    });

    it('kill() still rejects when remove times out and follow-up inspect finds the container', async () => {
      container.remove.mockReturnValue(new Promise(() => {}));
      container.inspect.mockResolvedValue({ State: { Running: false } });

      const start = Date.now();
      await expect(manager.kill('abc123')).rejects.toThrow(/timed out/);
      expect(container.inspect).toHaveBeenCalledTimes(1);
      expect(Date.now() - start).toBeLessThan(500);
    });

    it('getStatus() returns "unknown" when inspect hangs (graceful degradation)', async () => {
      container.inspect.mockReturnValue(new Promise(() => {}));
      const start = Date.now();
      const status = await manager.getStatus('abc123');
      expect(status).toBe('unknown');
      expect(Date.now() - start).toBeLessThan(500);
    });

    it('writeFile() rejects with timeout when putArchive hangs', async () => {
      container.putArchive.mockReturnValue(new Promise(() => {}));
      const start = Date.now();
      await expect(manager.writeFile('abc123', '/workspace/x', 'y')).rejects.toThrow(/timed out/);
      expect(Date.now() - start).toBeLessThan(500);
    });

    it('readFile() rejects with timeout when getArchive hangs', async () => {
      container.getArchive.mockReturnValue(new Promise(() => {}));
      const start = Date.now();
      await expect(manager.readFile('abc123', '/workspace/x')).rejects.toThrow(/timed out/);
      expect(Date.now() - start).toBeLessThan(500);
    });

    it('execInContainer() falls back to exit code 1 when exec.inspect hangs', async () => {
      const muxStream = new PassThrough();
      muxStream.resume();
      process.nextTick(() => muxStream.end());
      const exec = {
        start: vi.fn().mockResolvedValue(muxStream),
        inspect: vi.fn().mockReturnValue(new Promise(() => {})), // never resolves
      };
      container.exec.mockResolvedValue(exec);
      const start = Date.now();
      const result = await manager.execInContainer('abc123', ['true']);
      expect(result.exitCode).toBe(1);
      expect(Date.now() - start).toBeLessThan(500);
    });

    it('strict buffered execution refuses inspect timeout rather than inventing exit 1', async () => {
      const muxStream = new PassThrough();
      muxStream.resume();
      process.nextTick(() => muxStream.end());
      container.exec.mockResolvedValue({
        id: 'strict-timeout',
        start: vi.fn().mockResolvedValue(muxStream),
        inspect: vi.fn().mockReturnValue(new Promise(() => {})),
      });
      await expect(
        manager.execInContainer('abc123', ['proof'], { requireObservedExit: true }),
      ).rejects.toMatchObject({
        code: 'EXEC_EXIT_UNVERIFIED',
        message: expect.stringContaining('"inspectError":"timeout"'),
      });
    });

    it('redacts long args in exec.inspect timed out warn log', async () => {
      const bigStr = 'X'.repeat(50_000);
      const warnSpy = vi.spyOn(logger, 'warn');

      const muxStream = new PassThrough();
      muxStream.resume();
      process.nextTick(() => muxStream.end());
      const exec = {
        start: vi.fn().mockResolvedValue(muxStream),
        inspect: vi.fn().mockReturnValue(new Promise(() => {})), // never resolves → timeout
      };
      container.exec.mockResolvedValue(exec);

      const cmd = ['/run/autopod/agent-shim.sh', 'claude', '--flag', bigStr];
      await manager.execInContainer('abc123', cmd);

      const logCall = warnSpy.mock.calls.find(
        (c) => typeof c[1] === 'string' && c[1].includes('exec.inspect timed out'),
      );
      expect(logCall).toBeDefined();
      const logObj = logCall?.[0] as Record<string, unknown>;
      const loggedCommand = logObj.command as string[];
      expect(loggedCommand[3]).toBe('<arg: 50000 bytes>');
      expect(loggedCommand[0]).toBe('/run/autopod/agent-shim.sh');
    });
  });
});

// ─── Tar helper ──────────────────────────────────────────────

async function createTarStream(filename: string, content: string): Promise<NodeJS.ReadableStream> {
  const { pack } = await import('tar-stream');
  const p = pack();
  p.entry({ name: filename }, content);
  p.finalize();
  return p;
}

async function createTarStreamFromEntries(
  entries: Array<[filename: string, content: string]>,
): Promise<NodeJS.ReadableStream> {
  const { pack } = await import('tar-stream');
  const p = pack();
  for (const [filename, content] of entries) {
    p.entry({ name: filename }, content);
  }
  p.finalize();
  return p;
}

async function createTarStreamWithHeaders(
  entries: Array<
    | { name: string; content: string; type?: 'file' }
    | { name: string; type: 'symlink'; linkname: string }
    | { name: string; type: 'link'; linkname: string }
  >,
): Promise<NodeJS.ReadableStream> {
  const { pack } = await import('tar-stream');
  const p = pack();
  for (const entry of entries) {
    if (entry.type === 'symlink' || entry.type === 'link') {
      p.entry({ name: entry.name, type: entry.type, linkname: entry.linkname });
    } else {
      p.entry({ name: entry.name }, entry.content);
    }
  }
  p.finalize();
  return p;
}

function readdirAutopodStaging(hostPath: string): string[] {
  return readdirSync(hostPath).filter(
    (entry) => entry.startsWith('.autopod-sync-') || entry.startsWith('.autopod-extract-'),
  );
}

async function readTarEntries(
  buffer: Buffer,
): Promise<Array<{ name: string; type: 'file' | 'directory' }>> {
  const { extract } = await import('tar-stream');
  const entries: Array<{ name: string; type: 'file' | 'directory' }> = [];
  const ext = extract();
  const stream = new PassThrough();
  return new Promise((resolve, reject) => {
    ext.on('entry', (header, body, next) => {
      entries.push({
        name: header.name,
        type: header.type === 'directory' ? 'directory' : 'file',
      });
      body.resume();
      body.on('end', next);
    });
    ext.on('finish', () => resolve(entries));
    ext.on('error', reject);
    stream.pipe(ext);
    stream.end(buffer);
  });
}

async function readTarHeaders(
  buffer: Buffer,
): Promise<Array<{ name: string; mode: number; uid: number; gid: number }>> {
  const { extract } = await import('tar-stream');
  const headers: Array<{ name: string; mode: number; uid: number; gid: number }> = [];
  const ext = extract();
  const stream = new PassThrough();
  return new Promise((resolve, reject) => {
    ext.on('entry', (header, body, next) => {
      headers.push({
        name: header.name,
        mode: (header.mode ?? 0) & 0o7777,
        uid: header.uid ?? -1,
        gid: header.gid ?? -1,
      });
      body.resume();
      body.on('end', next);
    });
    ext.on('finish', () => resolve(headers));
    ext.on('error', reject);
    stream.pipe(ext);
    stream.end(buffer);
  });
}
