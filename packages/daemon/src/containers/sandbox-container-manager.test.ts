import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, posix } from 'node:path';
import type { Readable } from 'node:stream';
import { gunzipSync } from 'node:zlib';
import { AutopodError } from '@autopod/shared';
import pino from 'pino';
import { extract as tarExtract } from 'tar-stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ContainerManager, ContainerSpawnConfig } from '../interfaces/container-manager.js';
import { AzureSandboxApiClient } from './azure-sandbox-api-client.js';
import type {
  CreateSandboxOptions,
  SandboxApiClient,
  SandboxDescriptor,
  SandboxDirListing,
  SandboxEgressPolicy,
  SandboxExecChunk,
  SandboxExecOptions,
  SandboxExecResult,
  SandboxExposedPort,
  SandboxFileInfo,
  SandboxPortAuth,
  SandboxStatus,
  SandboxTerminalOptions,
  SandboxTerminalSession,
} from './sandbox-api-client.js';
import {
  SandboxContainerManager,
  sandboxEgressRefreshPayload,
  sandboxVolumeUploadOptions,
} from './sandbox-container-manager.js';

const archiveRace = vi.hoisted(() => ({ path: null as string | null, failuresRemaining: 0 }));

vi.mock('node:fs', async () => {
  const actual = await vi.importActual<typeof import('node:fs')>('node:fs');
  return {
    ...actual,
    lstatSync(path: Parameters<typeof actual.lstatSync>[0]) {
      if (archiveRace.path === String(path) && archiveRace.failuresRemaining > 0) {
        archiveRace.failuresRemaining--;
        actual.rmSync(path, { force: true });
        throw Object.assign(new Error(`ENOENT: no such file or directory, lstat '${path}'`), {
          code: 'ENOENT',
        });
      }
      return actual.lstatSync(path);
    },
  };
});

const logger = pino({ level: 'silent' });

afterEach(() => {
  archiveRace.path = null;
  archiveRace.failuresRemaining = 0;
});

interface FakeSandbox {
  status: SandboxStatus;
  dirs: Set<string>;
  files: Map<string, Buffer>;
  modes: Map<string, number>;
}

type ExecHandler = (
  id: string,
  command: string[],
  options?: SandboxExecOptions,
) => SandboxExecResult | Promise<SandboxExecResult>;

class FakeSandboxApiClient implements SandboxApiClient {
  getResourceKey?: (id: string) => string;
  readonly created: CreateSandboxOptions[] = [];
  readonly execCalls: Array<{ id: string; command: string[]; options?: SandboxExecOptions }> = [];
  readonly egressUpdates: Array<{ id: string; policy: SandboxEgressPolicy }> = [];
  readonly mkdirCalls: Array<{ id: string; path: string }> = [];
  readonly writeFileCalls: Array<{ id: string; path: string; size: number }> = [];
  readonly sandboxes = new Map<string, FakeSandbox>();
  private counter = 0;

  constructor(private readonly execHandler?: ExecHandler) {}

  async createSandbox(options: CreateSandboxOptions): Promise<string> {
    this.created.push(options);
    const id = `sbx-${++this.counter}`;
    this.sandboxes.set(id, {
      status: 'running',
      dirs: new Set(['/', '/tmp']),
      files: new Map(),
      modes: new Map(),
    });
    return id;
  }

  async destroy(sandboxId: string): Promise<void> {
    this.sandboxes.delete(sandboxId);
  }

  async exec(
    sandboxId: string,
    command: string[],
    options?: SandboxExecOptions,
  ): Promise<SandboxExecResult> {
    this.execCalls.push({ id: sandboxId, command, options });
    if (this.execHandler) return await this.execHandler(sandboxId, command, options);
    if (command[0] === 'sh' && command[3] === 'autopod-volume-extract') {
      const destination = command[4];
      const archivePath = command[5];
      if (!destination || !archivePath) throw new Error('malformed volume extraction command');
      const archiveParts = command.slice(6);
      if (!this.sandbox(sandboxId).files.has(archivePath)) {
        const contents = archiveParts.map((partPath) => {
          const content = this.sandbox(sandboxId).files.get(partPath);
          if (!content) throw new Error(`no such archive part: ${partPath}`);
          return content;
        });
        this.sandbox(sandboxId).files.set(archivePath, Buffer.concat(contents));
      }
      await this.extractArchive(sandboxId, destination, archivePath);
      for (const partPath of archiveParts) this.sandbox(sandboxId).files.delete(partPath);
    }
    return { stdout: '', stderr: '', exitCode: 0 };
  }

  async writeFile(sandboxId: string, path: string, content: Buffer): Promise<void> {
    const sandbox = this.sandbox(sandboxId);
    this.ensureDir(sandbox, dirname(path));
    sandbox.files.set(normalizeSandboxPath(path), content);
    this.writeFileCalls.push({ id: sandboxId, path, size: content.byteLength });
  }

  async readFile(sandboxId: string, path: string): Promise<Buffer> {
    const file = this.sandboxes.get(sandboxId)?.files.get(path);
    if (!file) throw new Error(`no such file: ${path}`);
    return file;
  }

  async mkdir(sandboxId: string, path: string): Promise<void> {
    this.ensureDir(this.sandbox(sandboxId), path);
    this.mkdirCalls.push({ id: sandboxId, path });
  }

  async listFiles(sandboxId: string, path: string): Promise<SandboxDirListing> {
    const sandbox = this.sandbox(sandboxId);
    const dir = normalizeSandboxPath(path);
    if (!sandbox.dirs.has(dir)) throw new Error(`no such directory: ${path}`);

    const entries = new Map<string, SandboxFileInfo>();
    for (const candidate of sandbox.dirs) {
      if (candidate === dir) continue;
      const rel = relativeSandboxPath(dir, candidate);
      if (!rel || rel.includes('/')) continue;
      entries.set(rel, {
        name: rel,
        path: candidate,
        isDirectory: true,
      });
    }
    for (const [candidate, content] of sandbox.files) {
      const rel = relativeSandboxPath(dir, candidate);
      if (!rel || rel.includes('/')) continue;
      entries.set(rel, {
        name: rel,
        path: candidate,
        size: content.byteLength,
        isDirectory: false,
        ...(sandbox.modes.has(candidate) ? { mode: String(sandbox.modes.get(candidate)) } : {}),
      });
    }

    return {
      path: dir,
      entries: [...entries.values()].sort((a, b) => a.path.localeCompare(b.path)),
    };
  }

  async updateEgress(sandboxId: string, policy: SandboxEgressPolicy): Promise<void> {
    this.egressUpdates.push({ id: sandboxId, policy });
  }

  readonly addPortCalls: Array<{ id: string; port: number; auth?: SandboxPortAuth }> = [];
  readonly removePortCalls: Array<{ id: string; port: number }> = [];

  async addPort(
    sandboxId: string,
    port: number,
    auth?: SandboxPortAuth,
  ): Promise<SandboxExposedPort> {
    this.addPortCalls.push({ id: sandboxId, port, auth });
    return { port, url: `https://${sandboxId}--${port}.test.adcproxy.io` };
  }

  async removePort(sandboxId: string, port: number): Promise<void> {
    this.removePortCalls.push({ id: sandboxId, port });
  }

  async suspend(sandboxId: string): Promise<void> {
    this.sandbox(sandboxId).status = 'stopped';
  }

  async resume(sandboxId: string): Promise<void> {
    this.sandbox(sandboxId).status = 'running';
  }

  async getStatus(sandboxId: string): Promise<SandboxStatus> {
    return this.sandboxes.get(sandboxId)?.status ?? 'deleted';
  }

  seedFile(sandboxId: string, path: string, content: Buffer, mode?: number): void {
    const sandbox = this.sandbox(sandboxId);
    this.ensureDir(sandbox, dirname(path));
    const normalized = normalizeSandboxPath(path);
    sandbox.files.set(normalized, content);
    if (mode !== undefined) sandbox.modes.set(normalized, mode);
  }

  private sandbox(id: string): FakeSandbox {
    const s = this.sandboxes.get(id);
    if (!s) throw new Error(`unknown sandbox: ${id}`);
    return s;
  }

  private ensureDir(sandbox: FakeSandbox, path: string): void {
    const normalized = normalizeSandboxPath(path);
    sandbox.dirs.add('/');
    let current = '';
    for (const segment of normalized.split('/').filter(Boolean)) {
      current += `/${segment}`;
      sandbox.dirs.add(current);
    }
  }

  private async extractArchive(
    sandboxId: string,
    destination: string,
    archivePath: string,
  ): Promise<void> {
    const sandbox = this.sandbox(sandboxId);
    const archive = sandbox.files.get(normalizeSandboxPath(archivePath));
    if (!archive) throw new Error(`no such archive: ${archivePath}`);
    this.ensureDir(sandbox, destination);

    const extract = tarExtract();
    await new Promise<void>((resolve, reject) => {
      extract.on('entry', (header, stream, next) => {
        const target = normalizeSandboxPath(posix.join(destination, header.name));
        if (header.type === 'directory') {
          this.ensureDir(sandbox, target);
          stream.resume();
          stream.on('end', next);
          return;
        }

        const chunks: Buffer[] = [];
        stream.on('data', (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
        stream.on('end', () => {
          this.ensureDir(sandbox, dirname(target));
          sandbox.files.set(
            target,
            header.type === 'symlink'
              ? Buffer.from(header.linkname ?? '', 'utf-8')
              : Buffer.concat(chunks),
          );
          sandbox.modes.set(target, header.mode ?? 0);
          next();
        });
        stream.on('error', reject);
      });
      extract.on('finish', resolve);
      extract.on('error', reject);
      extract.end(gunzipSync(archive));
    });
    sandbox.files.delete(normalizeSandboxPath(archivePath));
  }
}

class StrictParentFakeClient extends FakeSandboxApiClient {
  override async mkdir(sandboxId: string, path: string): Promise<void> {
    this.assertParentExists(sandboxId, path);
    await super.mkdir(sandboxId, path);
  }

  override async writeFile(sandboxId: string, path: string, content: Buffer): Promise<void> {
    this.assertParentExists(sandboxId, path);
    await super.writeFile(sandboxId, path, content);
  }

  private assertParentExists(sandboxId: string, path: string): void {
    const sandbox = this.sandboxes.get(sandboxId);
    if (!sandbox) throw new Error(`unknown sandbox: ${sandboxId}`);
    const parent = normalizeSandboxPath(posix.dirname(normalizeSandboxPath(path)));
    if (parent !== '/' && !sandbox.dirs.has(parent)) {
      throw new Error(`parent directory missing: ${parent}`);
    }
  }
}

/** A client variant exposing a native streaming exec. */
class StreamingFakeClient extends FakeSandboxApiClient {
  execStreamOptions: SandboxExecOptions | undefined;
  stdinChunks: string[] = [];

  async *execStream(
    _sandboxId: string,
    _command: string[],
    options?: SandboxExecOptions,
  ): AsyncIterable<SandboxExecChunk> {
    this.execStreamOptions = options;
    options?.onStdinWriter?.((data) => {
      this.stdinChunks.push(data.toString('utf-8'));
    });
    yield { stdout: 'chunk-1 ' };
    yield { stdout: 'chunk-2' };
    yield { stderr: 'warn' };
    yield { exitCode: 7 };
  }
}

class CancellableStreamingFakeClient extends FakeSandboxApiClient {
  cancelCalls = 0;

  async *execStream(
    _sandboxId: string,
    _command: string[],
    options?: SandboxExecOptions,
  ): AsyncIterable<SandboxExecChunk> {
    let release: (() => void) | undefined;
    const cancelled = new Promise<void>((resolve) => {
      release = resolve;
    });
    options?.onCancelReady?.(async () => {
      this.cancelCalls += 1;
      release?.();
    });
    yield { stdout: 'started' };
    await cancelled;
    yield { exitCode: 143 };
  }
}

class RejectingCancellationStreamingFakeClient extends FakeSandboxApiClient {
  async *execStream(
    _sandboxId: string,
    _command: string[],
    options?: SandboxExecOptions,
  ): AsyncIterable<SandboxExecChunk> {
    let releaseStream: (() => void) | undefined;
    const cancelled = new Promise<void>((resolve) => {
      releaseStream = resolve;
    });
    options?.onCancelReady?.(async () => {
      releaseStream?.();
      throw new Error('remote termination was not verified');
    });
    yield { stdout: 'started' };
    await cancelled;
    throw new Error('sandbox stream closed during rejected cancellation');
  }
}

/** A client variant exposing an interactive TTY session. */
class TerminalFakeClient extends FakeSandboxApiClient {
  readonly attachCalls: Array<{ id: string; options: SandboxTerminalOptions }> = [];
  readonly resumeCalls: string[] = [];

  override async resume(sandboxId: string): Promise<void> {
    this.resumeCalls.push(sandboxId);
    await super.resume(sandboxId);
  }

  async attachTerminal(
    sandboxId: string,
    options: SandboxTerminalOptions,
  ): Promise<SandboxTerminalSession> {
    if ((await this.getStatus(sandboxId)) !== 'running') {
      throw new Error(`sandbox ${sandboxId} is not running`);
    }
    this.attachCalls.push({ id: sandboxId, options });
    return {
      onData: () => {},
      onExit: () => {},
      onError: () => {},
      write: () => {},
      resize: () => {},
      close: () => {},
    };
  }
}

function readStream(stream: Readable): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    stream.on('data', (c: Buffer) => chunks.push(Buffer.from(c)));
    stream.on('end', () => resolve(Buffer.concat(chunks).toString('utf-8')));
    stream.on('error', reject);
  });
}

const baseConfig: ContainerSpawnConfig = {
  image: 'ewiacr.azurecr.io/autopod-node22:latest',
  podId: 'pod-1',
  env: {},
};

describe('SandboxContainerManager', () => {
  it('requires provider namespace evidence instead of adopting an owner label or bare UUID', async () => {
    const client = new FakeSandboxApiClient();
    const manager = new SandboxContainerManager(client, logger);
    await expect(manager.getResourceKey('original')).rejects.toMatchObject({
      code: 'CONTAINER_RESOURCE_IDENTITY_UNAVAILABLE',
    });
    client.getResourceKey = (id) => `https://region/sub/group/sandboxes/${id}`;
    await expect(manager.getResourceKey('original')).resolves.toBe(
      'https://region/sub/group/sandboxes/original',
    );
    expect(client.created).toHaveLength(0);
    expect(client.execCalls).toHaveLength(0);
  });
  describe('spawn', () => {
    it('creates a sandbox and returns its id', async () => {
      const client = new FakeSandboxApiClient();
      const mgr = new SandboxContainerManager(client, logger);
      const id = await mgr.spawn(baseConfig);
      expect(id).toBe('sbx-1');
      expect(client.created).toHaveLength(1);
      expect(client.created[0]?.image).toBe('ewiacr.azurecr.io/autopod-node22:latest');
      expect(client.created[0]?.env).toEqual({});
      expect(client.created[0]?.podId).toBe('pod-1');
    });

    it('rejects local-only warm image tags before calling Azure', async () => {
      const client = new FakeSandboxApiClient();
      const mgr = new SandboxContainerManager(client, logger);
      await expect(mgr.spawn({ ...baseConfig, image: 'autopod/test-app:latest' })).rejects.toThrow(
        /registry-qualified OCI image/,
      );
      expect(client.created).toHaveLength(0);
    });

    it('uses the default tier when no memory hint is given', async () => {
      const client = new FakeSandboxApiClient();
      await new SandboxContainerManager(client, logger).spawn(baseConfig);
      expect(client.created[0]?.tier).toBe('L');

      const client2 = new FakeSandboxApiClient();
      await new SandboxContainerManager(client2, logger, { defaultTier: 'M' }).spawn(baseConfig);
      expect(client2.created[0]?.tier).toBe('M');
    });

    it('derives the tier from memoryBytes', async () => {
      const client = new FakeSandboxApiClient();
      await new SandboxContainerManager(client, logger).spawn({
        ...baseConfig,
        memoryBytes: 1.5 * 1024 * 1024 * 1024,
      });
      expect(client.created[0]?.tier).toBe('M');
    });

    it('rejects memory beyond supported sandbox capacity before allocating a worker', async () => {
      const client = new FakeSandboxApiClient();
      await expect(
        new SandboxContainerManager(client, logger).spawn({
          ...baseConfig,
          memoryBytes: 10 * 1024 * 1024 * 1024,
        }),
      ).rejects.toThrow('requested 10 GiB');
      expect(client.created).toHaveLength(0);
      expect(client.execCalls).toHaveLength(0);
    });

    it.each([
      [8, 'XL'],
      [16, '2XL'],
      [32, '3XL'],
    ] as const)('selects the whole opt-in bundle for exactly %s GiB', async (gib, tier) => {
      const client = new FakeSandboxApiClient();
      await new SandboxContainerManager(client, logger).spawn({
        ...baseConfig,
        memoryBytes: gib * 1024 ** 3,
      });
      expect(client.created.map((created) => created.tier)).toEqual([tier]);
    });

    it.each([
      10, 12, 24, 64,
    ])('refuses a non-tier %s GiB request above L before allocating, naming XL, 2XL and 3XL', async (gib) => {
      const client = new FakeSandboxApiClient();
      const error = await new SandboxContainerManager(client, logger)
        .spawn({ ...baseConfig, memoryBytes: gib * 1024 ** 3 })
        .catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(AutopodError);
      expect(error).toMatchObject({ code: 'PREFLIGHT_INSUFFICIENT_MEMORY', statusCode: 409 });
      expect((error as Error).message).toContain('XL (8 GiB), 2XL (16 GiB) or 3XL (32 GiB)');
      expect(client.created).toHaveLength(0);
      expect(client.execCalls).toHaveLength(0);
    });

    it('does not warn when the request fits inside a tier', async () => {
      const client = new FakeSandboxApiClient();
      const warn = vi.fn();
      const loudLogger = { ...logger, warn } as unknown as typeof logger;
      await new SandboxContainerManager(client, loudLogger).spawn({
        ...baseConfig,
        memoryBytes: 2 * 1024 * 1024 * 1024,
      });
      expect(warn).not.toHaveBeenCalled();
    });

    it('maps network policy + allowed hosts to an egress policy', async () => {
      const client = new FakeSandboxApiClient();
      await new SandboxContainerManager(client, logger).spawn({
        ...baseConfig,
        networkPolicyMode: 'restricted',
        allowedHosts: ['api.github.com'],
      });
      expect(client.created[0]?.egressPolicy).toEqual({
        defaultAction: 'Deny',
        hostRules: [{ pattern: 'api.github.com', action: 'Allow' }],
      });
    });

    it('defaults to an allow-all egress policy', async () => {
      const client = new FakeSandboxApiClient();
      await new SandboxContainerManager(client, logger).spawn(baseConfig);
      expect(client.created[0]?.egressPolicy).toEqual({ defaultAction: 'Allow', hostRules: [] });
    });

    it.each([
      false,
      true,
    ])('protects reference input snapshots before returning and cleans up protection failure=%s', async (failProtection) => {
      const directory = mkdtempSync(join(tmpdir(), 'sandbox-inputs-'));
      try {
        writeFileSync(join(directory, 'manifest.json'), '{}');
        const client = new FakeSandboxApiClient();
        const exec = client.exec.bind(client);
        vi.spyOn(client, 'exec').mockImplementation(async (id, command, options) => {
          if (failProtection && command[0] === 'python3')
            return { exitCode: 1, stdout: '', stderr: 'permission denied' };
          return exec(id, command, options);
        });
        const promise = new SandboxContainerManager(client, logger).spawn({
          ...baseConfig,
          volumes: [{ host: directory, container: '/autopod/inputs', readOnly: true }],
        });
        if (failProtection) {
          await expect(promise).rejects.toThrow('Cannot protect');
          expect(client.sandboxes.size).toBe(0);
        } else {
          await promise;
          const protection = client.execCalls.find((call) => call.command[0] === 'python3');
          expect(protection?.options?.user).toBe('root');
          expect(protection?.command.join(' ')).toContain("root='/autopod/inputs'");
          expect(protection?.command.join(' ')).toContain('0o444');
        }
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    });

    it('preserves every admitted reference entry even when a path is named node_modules', async () => {
      const directory = mkdtempSync(join(tmpdir(), 'sandbox-reference-exact-'));
      try {
        mkdirSync(join(directory, 'files/node_modules/assets'), { recursive: true });
        writeFileSync(join(directory, 'manifest.json'), '{}');
        writeFileSync(join(directory, 'files/node_modules/assets/design.html'), '<p>Reference</p>');
        const client = new FakeSandboxApiClient();
        const id = await new SandboxContainerManager(client, logger).spawn({
          ...baseConfig,
          volumes: [{ host: directory, container: '/autopod/inputs', readOnly: true }],
        });
        expect(
          client.sandboxes
            .get(id)
            ?.files.get('/autopod/inputs/files/node_modules/assets/design.html')
            ?.toString(),
        ).toBe('<p>Reference</p>');
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    });

    it('uploads host volumes because sandboxes have no bind mounts', async () => {
      const hostDir = mkdtempSync(join(tmpdir(), 'sandbox-upload-'));
      try {
        mkdirSync(join(hostDir, 'src'));
        mkdirSync(join(hostDir, 'node_modules'));
        writeFileSync(join(hostDir, 'README.md'), 'hello');
        writeFileSync(join(hostDir, 'src', 'index.ts'), 'console.log("hi");');
        chmodSync(join(hostDir, 'src', 'index.ts'), 0o755);
        writeFileSync(join(hostDir, 'node_modules', 'left-pad.js'), 'skip');
        symlinkSync('README.md', join(hostDir, 'README-link'));

        const client = new FakeSandboxApiClient();
        const id = await new SandboxContainerManager(client, logger).spawn({
          ...baseConfig,
          volumes: [{ host: hostDir, container: '/mnt/worktree' }],
        });

        const files = client.sandboxes.get(id)?.files;
        expect(files?.get('/mnt/worktree/README.md')?.toString('utf-8')).toBe('hello');
        expect(files?.get('/mnt/worktree/src/index.ts')?.toString('utf-8')).toBe(
          'console.log("hi");',
        );
        expect(client.sandboxes.get(id)?.modes.get('/mnt/worktree/src/index.ts')).toBe(0o755);
        expect(files?.get('/mnt/worktree/README-link')?.toString('utf-8')).toBe('README.md');
        expect(files?.has('/mnt/worktree/node_modules/left-pad.js')).toBe(false);
        expect(client.mkdirCalls).toEqual([]);
        expect(client.execCalls).toHaveLength(1);
      } finally {
        rmSync(hostDir, { recursive: true, force: true });
      }
    });

    it('preserves a reviewed node_modules symlink while excluding dependency directories', async () => {
      const hostDir = mkdtempSync(join(tmpdir(), 'sandbox-dependency-link-'));
      try {
        writeFileSync(join(hostDir, 'package.json'), '{}');
        symlinkSync(
          '/opt/autopod-managed/portfolio-simulation/node_modules',
          join(hostDir, 'node_modules'),
        );
        const client = new FakeSandboxApiClient();
        const id = await new SandboxContainerManager(client, logger).spawn({
          ...baseConfig,
          volumes: [{ host: hostDir, container: '/repositories/portfolio' }],
        });
        expect(
          client.sandboxes.get(id)?.files.get('/repositories/portfolio/node_modules')?.toString(),
        ).toBe('/opt/autopod-managed/portfolio-simulation/node_modules');
      } finally {
        rmSync(hostDir, { recursive: true, force: true });
      }
    });

    it('retries a volume archive when a live Git pack entry disappears during traversal', async () => {
      const hostDir = mkdtempSync(join(tmpdir(), 'sandbox-upload-race-'));
      try {
        const volatilePack = join(hostDir, 'pack-volatile.rev');
        writeFileSync(join(hostDir, 'stable.pack'), 'stable');
        writeFileSync(volatilePack, 'repacked away');
        archiveRace.path = volatilePack;
        archiveRace.failuresRemaining = 1;

        const client = new FakeSandboxApiClient();
        const id = await new SandboxContainerManager(client, logger).spawn({
          ...baseConfig,
          volumes: [{ host: hostDir, container: '/bare.git' }],
        });

        expect(archiveRace.failuresRemaining).toBe(0);
        expect(client.sandboxes.get(id)?.files.get('/bare.git/stable.pack')?.toString()).toBe(
          'stable',
        );
        expect(client.sandboxes.get(id)?.files.has('/bare.git/pack-volatile.rev')).toBe(false);
      } finally {
        rmSync(hostDir, { recursive: true, force: true });
      }
    });

    it('uploads more than the Azure request limit with one bulk file request', async () => {
      const hostDir = mkdtempSync(join(tmpdir(), 'sandbox-bulk-upload-'));
      try {
        for (let index = 0; index < 700; index++) {
          writeFileSync(join(hostDir, `file-${index}.txt`), `content-${index}`);
        }

        const client = new FakeSandboxApiClient();
        const onProgress = vi.fn();
        await new SandboxContainerManager(client, logger).spawn({
          ...baseConfig,
          volumes: [{ host: hostDir, container: '/mnt/worktree' }],
          onProgress,
        });

        expect(client.writeFileCalls).toHaveLength(1);
        expect(onProgress).toHaveBeenCalledWith('Uploading workspace to sandbox…');
      } finally {
        rmSync(hostDir, { recursive: true, force: true });
      }
    });

    it('chunks large volume archives and reassembles them before extraction', async () => {
      const hostDir = mkdtempSync(join(tmpdir(), 'sandbox-chunked-upload-'));
      try {
        const expected = randomBytes(1024);
        writeFileSync(join(hostDir, 'payload.bin'), expected);

        const client = new FakeSandboxApiClient();
        const id = await new SandboxContainerManager(client, logger, {
          volumeUploadChunkBytes: 64,
        }).spawn({
          ...baseConfig,
          volumes: [{ host: hostDir, container: '/mnt/worktree' }],
        });

        expect(client.writeFileCalls.length).toBeGreaterThan(1);
        expect(client.sandboxes.get(id)?.files.get('/mnt/worktree/payload.bin')).toEqual(expected);
      } finally {
        rmSync(hostDir, { recursive: true, force: true });
      }
    });

    it('uploads a volume archive from temporary disk and removes it afterwards', async () => {
      const hostDir = mkdtempSync(join(tmpdir(), 'sandbox-spooled-upload-'));
      const spool = mkdtempSync(join(tmpdir(), 'sandbox-spool-'));
      try {
        const expected = randomBytes(4096);
        writeFileSync(join(hostDir, 'payload.bin'), expected);
        const spooledDuringUpload: number[] = [];
        class ObservingClient extends FakeSandboxApiClient {
          override async writeFile(sandboxId: string, path: string, content: Buffer) {
            spooledDuringUpload.push(readdirSync(spool).length);
            await super.writeFile(sandboxId, path, content);
          }
        }
        const client = new ObservingClient();
        const id = await new SandboxContainerManager(client, logger, {
          volumeUploadChunkBytes: 512,
          volumeArchiveDirectory: spool,
        }).spawn({ ...baseConfig, volumes: [{ host: hostDir, container: '/mnt/worktree' }] });

        expect(client.sandboxes.get(id)?.files.get('/mnt/worktree/payload.bin')).toEqual(expected);
        // Every chunk is read from the one archive on disk; none exceeds the chunk size.
        expect(spooledDuringUpload.length).toBeGreaterThan(1);
        expect(new Set(spooledDuringUpload)).toEqual(new Set([1]));
        expect(Math.max(...client.writeFileCalls.map((call) => call.size))).toBeLessThanOrEqual(
          512,
        );
        expect(readdirSync(spool)).toEqual([]);
      } finally {
        rmSync(hostDir, { recursive: true, force: true });
        rmSync(spool, { recursive: true, force: true });
      }
    });

    it('refuses a volume beyond the archive limit before uploading any of it', async () => {
      const hostDir = mkdtempSync(join(tmpdir(), 'sandbox-oversized-upload-'));
      const spool = mkdtempSync(join(tmpdir(), 'sandbox-spool-'));
      try {
        for (let index = 0; index < 8; index++)
          writeFileSync(join(hostDir, `pack-${index}.bin`), randomBytes(64 * 1024));
        const client = new FakeSandboxApiClient();

        await expect(
          new SandboxContainerManager(client, logger, {
            volumeArchiveMaxBytes: 100 * 1024,
            volumeArchiveDirectory: spool,
          }).spawn({ ...baseConfig, volumes: [{ host: hostDir, container: '/bare.git' }] }),
        ).rejects.toMatchObject({
          code: 'SANDBOX_VOLUME_TOO_LARGE',
          message: expect.stringContaining('/bare.git exceeds the 102400-byte archive limit'),
        });

        expect(client.writeFileCalls).toEqual([]);
        expect(client.sandboxes.size).toBe(0);
        expect(readdirSync(spool)).toEqual([]);
      } finally {
        rmSync(hostDir, { recursive: true, force: true });
        rmSync(spool, { recursive: true, force: true });
      }
    });

    it('removes the temporary archive when the upload fails', async () => {
      const hostDir = mkdtempSync(join(tmpdir(), 'sandbox-upload-fail-'));
      const spool = mkdtempSync(join(tmpdir(), 'sandbox-spool-'));
      try {
        writeFileSync(join(hostDir, 'README.md'), 'hello');
        class FailingWriteClient extends FakeSandboxApiClient {
          override async writeFile(): Promise<void> {
            throw new Error('write failed');
          }
        }
        await expect(
          new SandboxContainerManager(new FailingWriteClient(), logger, {
            volumeArchiveDirectory: spool,
          }).spawn({ ...baseConfig, volumes: [{ host: hostDir, container: '/mnt/worktree' }] }),
        ).rejects.toThrow('write failed');
        expect(readdirSync(spool)).toEqual([]);
      } finally {
        rmSync(hostDir, { recursive: true, force: true });
        rmSync(spool, { recursive: true, force: true });
      }
    });

    it('builds and uploads only the configured number of volume archives at once', async () => {
      const hostDir = mkdtempSync(join(tmpdir(), 'sandbox-concurrent-upload-'));
      const spool = mkdtempSync(join(tmpdir(), 'sandbox-spool-'));
      try {
        writeFileSync(join(hostDir, 'README.md'), 'hello');
        let uploading = 0;
        let mostUploading = 0;
        let mostSpooled = 0;
        class SlowClient extends FakeSandboxApiClient {
          override async writeFile(sandboxId: string, path: string, content: Buffer) {
            mostUploading = Math.max(mostUploading, ++uploading);
            mostSpooled = Math.max(mostSpooled, readdirSync(spool).length);
            await new Promise((resolve) => setTimeout(resolve, 20));
            uploading--;
            await super.writeFile(sandboxId, path, content);
          }
        }
        const client = new SlowClient();
        const manager = new SandboxContainerManager(client, logger, {
          volumeUploadConcurrency: 2,
          volumeArchiveDirectory: spool,
        });

        const ids = await Promise.all(
          Array.from({ length: 5 }, () =>
            manager.spawn({
              ...baseConfig,
              volumes: [{ host: hostDir, container: '/mnt/worktree' }],
            }),
          ),
        );

        expect(mostUploading).toBe(2);
        expect(mostSpooled).toBe(2);
        for (const id of ids)
          expect(client.sandboxes.get(id)?.files.get('/mnt/worktree/README.md')?.toString()).toBe(
            'hello',
          );
        expect(readdirSync(spool)).toEqual([]);
      } finally {
        rmSync(hostDir, { recursive: true, force: true });
        rmSync(spool, { recursive: true, force: true });
      }
    });

    it('releases an upload slot when an earlier upload fails', async () => {
      const hostDir = mkdtempSync(join(tmpdir(), 'sandbox-slot-release-'));
      try {
        writeFileSync(join(hostDir, 'README.md'), 'hello');
        let failures = 1;
        class FailingOnceClient extends FakeSandboxApiClient {
          override async writeFile(sandboxId: string, path: string, content: Buffer) {
            if (failures-- > 0) throw new Error('write failed');
            await super.writeFile(sandboxId, path, content);
          }
        }
        const client = new FailingOnceClient();
        const manager = new SandboxContainerManager(client, logger, {
          volumeUploadConcurrency: 1,
        });
        const config = { ...baseConfig, volumes: [{ host: hostDir, container: '/mnt/worktree' }] };

        const [failed, queued] = await Promise.allSettled([
          manager.spawn(config),
          manager.spawn(config),
        ]);

        expect(failed).toMatchObject({ status: 'rejected' });
        expect(queued).toMatchObject({ status: 'fulfilled' });
      } finally {
        rmSync(hostDir, { recursive: true, force: true });
      }
    });

    it('reads volume upload limits from the environment and ignores invalid values', () => {
      expect(
        sandboxVolumeUploadOptions({
          SANDBOX_VOLUME_UPLOAD_CONCURRENCY: '3',
          SANDBOX_VOLUME_MAX_ARCHIVE_BYTES: '1048576',
        }),
      ).toEqual({ volumeUploadConcurrency: 3, volumeArchiveMaxBytes: 1048576 });
      expect(
        sandboxVolumeUploadOptions({
          SANDBOX_VOLUME_UPLOAD_CONCURRENCY: '0',
          SANDBOX_VOLUME_MAX_ARCHIVE_BYTES: 'unlimited',
        }),
      ).toEqual({});
      expect(sandboxVolumeUploadOptions({ SANDBOX_VOLUME_UPLOAD_CONCURRENCY: ' ' })).toEqual({});
    });

    it('creates sandbox parent directories before uploading nested volume paths', async () => {
      const hostDir = mkdtempSync(join(tmpdir(), 'sandbox-nested-upload-'));
      try {
        writeFileSync(join(hostDir, 'README.md'), 'hello');

        const client = new StrictParentFakeClient();
        const id = await new SandboxContainerManager(client, logger).spawn({
          ...baseConfig,
          volumes: [{ host: hostDir, container: '/home/ewi/.autopod/repos/worktree' }],
        });

        expect(
          client.sandboxes.get(id)?.files.get('/home/ewi/.autopod/repos/worktree/README.md'),
        ).toEqual(Buffer.from('hello'));
        expect(client.mkdirCalls).toEqual([]);
      } finally {
        rmSync(hostDir, { recursive: true, force: true });
      }
    });

    it('cleans up the sandbox when volume upload fails', async () => {
      const hostDir = mkdtempSync(join(tmpdir(), 'sandbox-upload-fail-'));
      try {
        writeFileSync(join(hostDir, 'README.md'), 'hello');
        class FailingWriteClient extends FakeSandboxApiClient {
          override async writeFile(): Promise<void> {
            throw new Error('write failed');
          }
        }
        const client = new FailingWriteClient();
        await expect(
          new SandboxContainerManager(client, logger).spawn({
            ...baseConfig,
            volumes: [{ host: hostDir, container: '/mnt/worktree' }],
          }),
        ).rejects.toThrow('write failed');
        expect(client.created).toHaveLength(1);
        expect(client.sandboxes.size).toBe(0);
      } finally {
        rmSync(hostDir, { recursive: true, force: true });
      }
    });
  });

  describe('lifecycle', () => {
    it('kill destroys the sandbox', async () => {
      const client = new FakeSandboxApiClient();
      const mgr = new SandboxContainerManager(client, logger);
      const id = await mgr.spawn(baseConfig);
      await mgr.kill(id);
      expect(client.sandboxes.has(id)).toBe(false);
    });

    it('treats an already-destroyed sandbox as successfully cleaned', async () => {
      class NotFoundAfterDestroyClient extends FakeSandboxApiClient {
        override async destroy(sandboxId: string): Promise<void> {
          if (!this.sandboxes.has(sandboxId)) {
            throw Object.assign(new Error('sandbox not found'), { statusCode: 404 });
          }
          await super.destroy(sandboxId);
        }
      }
      const client = new NotFoundAfterDestroyClient();
      const mgr = new SandboxContainerManager(client, logger);

      await expect(
        mgr.spawn({
          ...baseConfig,
          onCreated: () => {
            throw new Error('durable identity rejected');
          },
        }),
      ).rejects.toThrow('durable identity rejected');
      await expect(mgr.kill('sbx-1')).resolves.toBeUndefined();
    });

    it('stop/start map to suspend/resume', async () => {
      const client = new FakeSandboxApiClient();
      const mgr = new SandboxContainerManager(client, logger);
      const id = await mgr.spawn(baseConfig);

      await mgr.stop(id);
      expect(await mgr.getStatus(id)).toBe('stopped');
      await mgr.start(id);
      expect(await mgr.getStatus(id)).toBe('running');
    });

    it('requires a complete sandbox inventory and refuses live or unknown resources', async () => {
      class ListingClient extends FakeSandboxApiClient {
        listSandboxes = vi.fn().mockResolvedValue([
          { id: 'tracked', labels: {}, state: 'Stopped' },
          {
            id: 'unbound',
            labels: { managedBy: 'autopod', podId: 'failed-pod' },
            state: 'Running',
          },
        ]);
      }
      const client = new ListingClient();
      const mgr = new SandboxContainerManager(client, logger);
      await expect(mgr.isPodExecutionStopped('failed-pod', 'tracked')).resolves.toBe(false);
      expect(client.listSandboxes).toHaveBeenCalledWith({ requireComplete: true });
      client.listSandboxes.mockResolvedValueOnce([{ id: 'tracked', labels: {}, state: 'Unknown' }]);
      await expect(mgr.isPodExecutionStopped('failed-pod', 'tracked')).resolves.toBe(false);
      client.listSandboxes.mockResolvedValueOnce([
        { id: 'tracked', labels: {}, state: 'Suspended' },
      ]);
      await expect(mgr.isPodExecutionStopped('failed-pod', 'tracked')).resolves.toBe(true);
      client.listSandboxes.mockResolvedValueOnce([]);
      await expect(mgr.isPodExecutionStopped('failed-pod', 'tracked')).resolves.toBe(true);
      client.listSandboxes.mockResolvedValueOnce([]);
      await expect(mgr.isPodExecutionStopped('failed-pod', null)).resolves.toBe(false);
    });

    it('listSandboxes passes the group listing through', async () => {
      class ListingClient extends FakeSandboxApiClient {
        async listSandboxes(): Promise<SandboxDescriptor[]> {
          return [{ id: 'sbx-1', labels: { managedBy: 'autopod' }, state: 'Stopped' }];
        }
      }
      const mgr = new SandboxContainerManager(new ListingClient(), logger);
      await expect(mgr.listSandboxes()).resolves.toEqual([
        { id: 'sbx-1', labels: { managedBy: 'autopod' }, state: 'Stopped' },
      ]);
    });

    it('listSandboxes reports undefined when the client cannot list', async () => {
      // Distinguishable from "the group is empty" so orphan reaping can disable
      // itself loudly instead of silently concluding there is nothing to clean.
      const mgr = new SandboxContainerManager(new FakeSandboxApiClient(), logger);
      await expect(mgr.listSandboxes()).resolves.toBeUndefined();
    });

    it('getStatus returns deleted for a missing sandbox', async () => {
      const mgr = new SandboxContainerManager(new FakeSandboxApiClient(), logger);
      expect(await mgr.getStatus('nope')).toBe('deleted');
    });

    it('getStatus returns unknown when Sandbox status is indeterminate', async () => {
      class UnavailableStatusClient extends FakeSandboxApiClient {
        override async getStatus(): Promise<SandboxStatus> {
          throw new Error('data plane unavailable');
        }
      }
      const mgr = new SandboxContainerManager(new UnavailableStatusClient(), logger);
      expect(await mgr.getStatus('sbx-uncertain')).toBe('unknown');
    });

    it('does not attach a terminal after captured task authority changes during wakeup', async () => {
      const client = new TerminalFakeClient();
      const mgr = new SandboxContainerManager(client, logger);
      const id = await mgr.spawn(baseConfig);
      let held = false;
      vi.spyOn(client, 'resume').mockImplementation(async () => {
        held = true;
      });
      const options = {
        cols: 80,
        rows: 24,
        assertCurrent: () => {
          if (held) throw new Error('Validation custody held');
        },
      };
      await expect(mgr.attachTerminal(id, options)).rejects.toThrow('Validation custody held');
      expect(client.attachCalls).toEqual([]);
    });

    it('attachTerminal resumes an auto-suspended sandbox before attaching', async () => {
      const client = new TerminalFakeClient();
      const mgr = new SandboxContainerManager(client, logger);
      const id = await mgr.spawn(baseConfig);
      await mgr.stop(id);

      const session = await mgr.attachTerminal?.(id, { cols: 120, rows: 40 });

      expect(session).toBeDefined();
      expect(client.resumeCalls).toEqual([id]);
      expect(await mgr.getStatus(id)).toBe('running');
      expect(client.attachCalls).toHaveLength(1);
      expect(client.attachCalls[0]?.options.shellCommand).toContain('tmux new-session -A -s main');
      expect(client.attachCalls[0]?.options.env).toEqual({ COLUMNS: '120', LINES: '40' });
    });

    it('attachTerminal rejects when the data-plane client has no TTY support', async () => {
      const client = new FakeSandboxApiClient();
      const mgr = new SandboxContainerManager(client, logger);
      const id = await mgr.spawn(baseConfig);
      await expect(mgr.attachTerminal?.(id, { cols: 80, rows: 24 })).rejects.toThrow(
        /no exec-stream TTY support/,
      );
    });

    it('refreshFirewall reapplies the last known policy by default', async () => {
      const client = new FakeSandboxApiClient();
      const mgr = new SandboxContainerManager(client, logger);
      const id = await mgr.spawn({
        ...baseConfig,
        networkPolicyMode: 'restricted',
        allowedHosts: ['api.github.com'],
      });
      await expect(mgr.refreshFirewall(id, '#!/bin/sh\niptables ...')).resolves.toBeUndefined();
      expect(client.egressUpdates).toEqual([
        {
          id,
          policy: {
            defaultAction: 'Deny',
            hostRules: [{ pattern: 'api.github.com', action: 'Allow' }],
          },
        },
      ]);
    });

    it('refreshFirewall accepts a sandbox egress refresh payload', async () => {
      const client = new FakeSandboxApiClient();
      const mgr = new SandboxContainerManager(client, logger);
      const id = await mgr.spawn(baseConfig);
      await mgr.refreshFirewall(
        id,
        sandboxEgressRefreshPayload('restricted', ['api.github.com', 'pypi.org']),
      );
      expect(client.egressUpdates.at(-1)).toEqual({
        id,
        policy: {
          defaultAction: 'Deny',
          hostRules: [
            { pattern: 'api.github.com', action: 'Allow' },
            { pattern: 'pypi.org', action: 'Allow' },
          ],
        },
      });
    });
  });

  describe('file I/O', () => {
    it('writes and reads back a string file', async () => {
      const client = new FakeSandboxApiClient();
      const mgr = new SandboxContainerManager(client, logger);
      const id = await mgr.spawn(baseConfig);
      await mgr.writeFile(id, '/work/hello.txt', 'hi there');
      expect(await mgr.readFile(id, '/work/hello.txt')).toBe('hi there');
    });

    it('hands a protected file to the container user as root after the root-owned upload', async () => {
      const client = new FakeSandboxApiClient();
      const mgr = new SandboxContainerManager(client, logger);
      const id = await mgr.spawn(baseConfig);
      const before = client.execCalls.length;
      await mgr.writeFile(id, '/run/autopod/token', 'secret', { mode: 0o400 });
      expect(client.execCalls.slice(before).map((c) => [c.command, c.options?.user])).toEqual([
        [['chown', '1000:1000', '/run/autopod/token'], 'root'],
        [['chmod', '0400', '/run/autopod/token'], 'root'],
      ]);
    });

    it('refuses to report a protected write it could not secure', async () => {
      const client = new FakeSandboxApiClient(async (_id, command) =>
        command[0] === 'chmod'
          ? { stdout: '', stderr: 'denied', exitCode: 1 }
          : { stdout: '', stderr: '', exitCode: 0 },
      );
      const mgr = new SandboxContainerManager(client, logger);
      const id = await mgr.spawn(baseConfig);
      await expect(
        mgr.writeFile(id, '/run/autopod/token', 'secret', { mode: 0o600 }),
      ).rejects.toMatchObject({ code: 'SECRET_FILE_PERMISSIONS', statusCode: 503 });
    });

    it('readFileBinary returns raw bytes', async () => {
      const client = new FakeSandboxApiClient();
      const mgr = new SandboxContainerManager(client, logger);
      const id = await mgr.spawn(baseConfig);
      const bytes = Buffer.from([0x00, 0xff, 0x10]);
      await mgr.writeFile(id, '/work/blob.bin', bytes);
      expect(await mgr.readFileBinary(id, '/work/blob.bin')).toEqual(bytes);
    });

    it('publishes managed controls through the files data plane with a digest-last marker', async () => {
      const client = new FakeSandboxApiClient();
      const mgr = new SandboxContainerManager(client, logger);
      const id = await mgr.spawn(baseConfig);
      const content = '{"message":"continue"}';

      await mgr.writeManagedControl(id, '/run/dispatcher-managed-one', 'request-one', content);

      expect(await mgr.readFile(id, '/run/dispatcher-managed-one/followup-request-one.json')).toBe(
        content,
      );
      expect(await mgr.readFile(id, '/run/dispatcher-managed-one/followup-request-one.ready')).toBe(
        createHash('sha256').update(content).digest('hex'),
      );
      expect(client.execCalls).toHaveLength(0);
      expect(client.writeFileCalls.slice(-2).map((call) => call.path)).toEqual([
        '/run/dispatcher-managed-one/followup-request-one.json',
        '/run/dispatcher-managed-one/followup-request-one.ready',
      ]);
    });

    it('reports only the managed-control phase and allowlisted HTTP status', async () => {
      class RejectedFileClient extends FakeSandboxApiClient {
        override async writeFile(): Promise<void> {
          throw new AutopodError('private provider response', 'AZURE_SANDBOX_HTTP_ERROR', 409);
        }
      }
      const mgr = new SandboxContainerManager(new RejectedFileClient(), logger);
      const id = await mgr.spawn(baseConfig);

      await expect(
        mgr.writeManagedControl(
          id,
          '/run/dispatcher-managed-one',
          'request-one',
          '{"message":"continue"}',
        ),
      ).rejects.toThrow('managed-codex-follow-up-file-payload-http-409');
    });
  });

  describe('exec', () => {
    it('refuses unsupported bounded buffered evidence before dispatch', async () => {
      const client = new FakeSandboxApiClient();
      const mgr = new SandboxContainerManager(client, logger);
      await expect(
        mgr.execInContainer('candidate', ['fixed-probe'], { maxOutputBytes: 65536 }),
      ).rejects.toMatchObject({ code: 'EXEC_OUTPUT_BOUND_UNSUPPORTED' });
      expect(client.execCalls).toHaveLength(0);
    });

    it('maps exec result and options', async () => {
      const client = new FakeSandboxApiClient(() => ({
        stdout: 'out',
        stderr: 'err',
        exitCode: 3,
      }));
      const mgr = new SandboxContainerManager(client, logger);
      const id = await mgr.spawn(baseConfig);
      const result = await mgr.execInContainer(id, ['ls', '-la'], {
        cwd: '/work',
        timeout: 5000,
        user: 'root',
        env: { FOO: 'bar' },
      });
      expect(result).toEqual({ stdout: 'out', stderr: 'err', exitCode: 3 });
      const call = client.execCalls.at(-1);
      expect(call?.command).toEqual(['ls', '-la']);
      expect(call?.options).toEqual({
        cwd: '/work',
        timeoutMs: 5000,
        user: 'root',
        env: { FOO: 'bar' },
      });
    });

    it('execStreaming rejects when no native stream is available', async () => {
      const client = new FakeSandboxApiClient(() => ({
        stdout: 'hello world',
        stderr: '',
        exitCode: 0,
      }));
      const mgr = new SandboxContainerManager(client, logger);
      const id = await mgr.spawn(baseConfig);
      await expect(mgr.execStreaming(id, ['echo', 'hi'])).rejects.toThrow(
        /Sandbox streaming exec is not supported/,
      );
    });

    it('execStreaming uses the native stream when available', async () => {
      const client = new StreamingFakeClient();
      const mgr = new SandboxContainerManager(client, logger);
      const id = await mgr.spawn(baseConfig);
      const stream = await mgr.execStreaming(id, ['slow']);
      const [out, err, code] = await Promise.all([
        readStream(stream.stdout),
        readStream(stream.stderr),
        stream.exitCode,
      ]);
      expect(out).toBe('chunk-1 chunk-2');
      expect(err).toBe('warn');
      expect(code).toBe(7);
    });

    it('preserves concrete non-dispatch evidence without inventing an exit', async () => {
      const { ExecNotDispatchedError } = await import('./exec-exit-evidence.js');
      const client = new StreamingFakeClient();
      const failure = new ExecNotDispatchedError(
        'wrapper-staging',
        new AutopodError('Upload rejected', 'AZURE_SANDBOX_API', 403),
      );
      // biome-ignore lint/correctness/useYield: a pre-dispatch failure yields no process output
      vi.spyOn(client, 'execStream').mockImplementation(async function* () {
        throw failure;
      });
      const mgr = new SandboxContainerManager(client, logger);
      const stream = await mgr.execStreaming(await mgr.spawn(baseConfig), ['target']);
      await expect(stream.exitCode).rejects.toBe(failure);
      await expect(readStream(stream.stdout)).resolves.toBe('');
    });

    it('retains an observed native exit despite a subsequent transport error', async () => {
      const client = new StreamingFakeClient();
      vi.spyOn(client, 'execStream').mockImplementation(async function* () {
        yield { stdout: 'retained', exitCode: 7 };
        throw new Error('transport closed after exit');
      });
      const mgr = new SandboxContainerManager(client, logger);
      const id = await mgr.spawn(baseConfig);
      const stream = await mgr.execStreaming(id, ['cmd']);
      await expect(stream.exitCode).resolves.toBe(7);
      await expect(readStream(stream.stdout)).resolves.toBe('retained');
    });

    it('does not fabricate a zero exit when the native stream ends without an exit frame', async () => {
      const client = new StreamingFakeClient();
      vi.spyOn(client, 'execStream').mockImplementation(async function* () {
        yield { stdout: 'retained output' };
      });
      const mgr = new SandboxContainerManager(client, logger);
      const id = await mgr.spawn(baseConfig);
      const stream = await mgr.execStreaming(id, ['cmd']);
      await expect(stream.exitCode).rejects.toMatchObject({ code: 'EXEC_EXIT_UNVERIFIED' });
      await expect(readStream(stream.stdout)).resolves.toBe('retained output');
    });

    it.each([
      'confirmed',
      'failed',
    ] as const)('preserves timeout cause with %s cleanup without inventing an exit', async (cleanup) => {
      const client = new StreamingFakeClient();
      vi.spyOn(client, 'execStream').mockImplementation(async function* () {
        yield { stdout: 'FAIL observed test case\n' };
        throw Object.assign(new AutopodError('timed out', 'AZURE_SANDBOX_TIMEOUT', 504), {
          execution: { cause: 'timeout', timeoutMs: 600_000, cleanup },
        });
      });
      const mgr = new SandboxContainerManager(client, logger);
      const id = await mgr.spawn(baseConfig);
      const stream = await mgr.execStreaming(id, ['cmd']);
      await expect(stream.exitCode).rejects.toMatchObject({
        code: 'EXEC_EXIT_UNVERIFIED',
        execution: { cause: 'timeout', timeoutMs: 600_000, cleanup },
      });
      await expect(readStream(stream.stdout)).resolves.toContain('FAIL observed test case');
    });

    it('execStreaming exposes writable stdin for native streams', async () => {
      const client = new StreamingFakeClient();
      const mgr = new SandboxContainerManager(client, logger);
      const id = await mgr.spawn(baseConfig);
      const stream = await mgr.execStreaming(id, ['cat'], { stdin: true });

      expect(stream.stdin).toBeDefined();
      stream.stdin?.write('hello\n');

      const [out, code] = await Promise.all([readStream(stream.stdout), stream.exitCode]);
      expect(out).toBe('chunk-1 chunk-2');
      expect(code).toBe(7);
      expect(client.execStreamOptions?.stdin).toBe(true);
      expect(client.stdinChunks).toEqual(['hello\n']);
    });

    it('kill terminates the remote native exec and unblocks its streams', async () => {
      const client = new CancellableStreamingFakeClient();
      const mgr = new SandboxContainerManager(client, logger);
      const id = await mgr.spawn(baseConfig);
      const stream = await mgr.execStreaming(id, ['pi', 'rpc'], { stdin: true });
      const output = readStream(stream.stdout);

      await stream.kill();

      await expect(output).resolves.toBe('');
      await expect(stream.exitCode).rejects.toMatchObject({ code: 'EXEC_EXIT_UNVERIFIED' });
      await expect(stream.exitCode).rejects.toMatchObject({
        execution: { cause: 'cancelled', cleanup: 'unverified' },
      });
      expect(client.cancelCalls).toBe(1);
    });

    it('does not write after EOF when native cancellation rejects', async () => {
      const client = new RejectingCancellationStreamingFakeClient();
      const mgr = new SandboxContainerManager(client, logger);
      const id = await mgr.spawn(baseConfig);
      const stream = await mgr.execStreaming(id, ['codex', 'exec']);
      const stdoutErrors: Error[] = [];
      const stderrErrors: Error[] = [];
      stream.stdout.on('error', (err) => stdoutErrors.push(err));
      stream.stderr.on('error', (err) => stderrErrors.push(err));
      const started = new Promise<void>((resolve) => {
        stream.stdout.once('data', () => resolve());
      });
      const stdout = readStream(stream.stdout);
      const stderr = readStream(stream.stderr);
      await started;

      await expect(stream.kill()).rejects.toThrow('remote termination was not verified');

      await expect(stream.exitCode).rejects.toMatchObject({ code: 'EXEC_EXIT_UNVERIFIED' });
      await expect(stdout).resolves.toBe('started');
      await expect(stderr).resolves.toBe('');
      expect(stdoutErrors).toEqual([]);
      expect(stderrErrors).toEqual([]);
    });
  });

  describe('exposePort', () => {
    it('exposes a port with an Entra allowlist and returns the URL', async () => {
      const client = new FakeSandboxApiClient();
      const mgr = new SandboxContainerManager(client, logger);
      const id = await mgr.spawn(baseConfig);

      const tenantId = '00000000-0000-4000-8000-000000000001';
      vi.stubEnv('ENTRA_TENANT_ID', tenantId);
      const exposed = await mgr.exposePort(id, 3000, { entraEmails: ['ewi@projectum.com'] });

      expect(exposed.url).toBe(`https://${id}--3000.test.adcproxy.io`);
      expect(client.addPortCalls).toEqual([
        { id, port: 3000, auth: { mode: 'entra', emails: ['ewi@projectum.com'], tenantId } },
      ]);
    });

    it('exposes anonymously only when explicitly requested', async () => {
      const client = new FakeSandboxApiClient();
      const mgr = new SandboxContainerManager(client, logger);
      const id = await mgr.spawn(baseConfig);

      await mgr.exposePort(id, 8080, { anonymous: true });

      expect(client.addPortCalls[0]?.auth).toEqual({ mode: 'anonymous' });
    });

    it('unexposePort delegates to the client', async () => {
      const client = new FakeSandboxApiClient();
      const mgr = new SandboxContainerManager(client, logger);
      const id = await mgr.spawn(baseConfig);

      await mgr.unexposePort(id, 3000);

      expect(client.removePortCalls).toEqual([{ id, port: 3000 }]);
    });
  });

  describe('extractDirectoryFromContainer', () => {
    it('resumes the retained idle sandbox before reading its preserved files', async () => {
      const hostDir = mkdtempSync(join(tmpdir(), 'sandbox-idle-preservation-'));
      const client = new TerminalFakeClient();
      const mgr = new SandboxContainerManager(client, logger);
      const id = await mgr.spawn(baseConfig);
      client.seedFile(id, '/state/research.md', Buffer.from('settled worker evidence'));
      await client.suspend(id);
      const list = client.listFiles.bind(client);
      vi.spyOn(client, 'listFiles').mockImplementation(async (...args) => {
        if ((await client.getStatus(id)) !== 'running') throw new Error('GlobalSandboxNotRunning');
        return list(...args);
      });
      try {
        await mgr.extractDirectoryFromContainer(id, '/state', hostDir);
        expect(readFileSync(join(hostDir, 'research.md'), 'utf8')).toBe('settled worker evidence');
        expect(client.resumeCalls).toEqual([id]);
        expect(client.created).toHaveLength(1);
        expect(client.execCalls).toHaveLength(0);
      } finally {
        rmSync(hostDir, { recursive: true, force: true });
      }
    });

    it('preserves the old destination when resuming the source fails', async () => {
      const hostDir = mkdtempSync(join(tmpdir(), 'sandbox-resume-failed-'));
      const client = new FakeSandboxApiClient();
      const mgr = new SandboxContainerManager(client, logger);
      const id = await mgr.spawn(baseConfig);
      client.seedFile(id, '/state/research.md', Buffer.from('new evidence'));
      vi.spyOn(client, 'resume').mockRejectedValue(new Error('source resume unavailable'));
      const listing = vi.spyOn(client, 'listFiles');
      try {
        writeFileSync(join(hostDir, 'research.md'), 'original destination');
        await expect(mgr.extractDirectoryFromContainer(id, '/state', hostDir)).rejects.toThrow(
          'source resume unavailable',
        );
        expect(listing).not.toHaveBeenCalled();
        expect(readFileSync(join(hostDir, 'research.md'), 'utf8')).toBe('original destination');
      } finally {
        rmSync(hostDir, { recursive: true, force: true });
      }
    });

    it('rechecks lifecycle ownership after resuming the source', async () => {
      const hostDir = mkdtempSync(join(tmpdir(), 'sandbox-resume-superseded-'));
      const client = new FakeSandboxApiClient();
      const mgr = new SandboxContainerManager(client, logger);
      const id = await mgr.spawn(baseConfig);
      let current = true;
      vi.spyOn(client, 'resume').mockImplementation(async () => {
        current = false;
      });
      const listing = vi.spyOn(client, 'listFiles');
      try {
        await expect(
          mgr.extractDirectoryFromContainer(id, '/state', hostDir, undefined, {
            assertCurrent() {
              if (!current) throw new Error('source lifecycle superseded');
            },
          }),
        ).rejects.toThrow('source lifecycle superseded');
        expect(listing).not.toHaveBeenCalled();
      } finally {
        rmSync(hostDir, { recursive: true, force: true });
      }
    });

    it.each([
      'abort',
      'supersede',
    ] as const)('does not publish an extracted snapshot after %s', async (reason) => {
      const hostDir = mkdtempSync(join(tmpdir(), 'sandbox-owned-extract-'));
      const client = new FakeSandboxApiClient();
      const mgr = new SandboxContainerManager(client, logger);
      const id = await mgr.spawn(baseConfig);
      const controller = new AbortController();
      let current = true;
      let release!: () => void;
      let started!: () => void;
      const pending = new Promise<void>((resolve) => {
        release = resolve;
      });
      const entered = new Promise<void>((resolve) => {
        started = resolve;
      });
      const read = client.readFile.bind(client);
      vi.spyOn(client, 'readFile').mockImplementationOnce(async (...args) => {
        started();
        await pending;
        return read(...args);
      });
      try {
        writeFileSync(join(hostDir, 'session.jsonl'), 'current history');
        client.seedFile(id, '/state/session.jsonl', Buffer.from('late history'));
        const extraction = mgr.extractDirectoryFromContainer(id, '/state', hostDir, undefined, {
          signal: controller.signal,
          assertCurrent() {
            if (!current) throw new Error('superseded extraction');
          },
        });
        await entered;
        if (reason === 'abort') controller.abort(new Error('aborted extraction'));
        else current = false;
        release();
        await expect(extraction).rejects.toThrow(/aborted extraction|superseded extraction/);
        expect(readFileSync(join(hostDir, 'session.jsonl'), 'utf-8')).toBe('current history');
      } finally {
        release();
        rmSync(hostDir, { recursive: true, force: true });
      }
    });

    it('retains a newer published snapshot while a superseded collector is still writing', async () => {
      const root = mkdtempSync(join(tmpdir(), 'sandbox-overlap-extract-'));
      const hostDir = join(root, 'current');
      const client = new FakeSandboxApiClient();
      const mgr = new SandboxContainerManager(client, logger);
      const oldId = await mgr.spawn(baseConfig);
      const newId = await mgr.spawn(baseConfig);
      let current = true;
      let release!: () => void;
      let started!: () => void;
      const pending = new Promise<void>((resolve) => {
        release = resolve;
      });
      const entered = new Promise<void>((resolve) => {
        started = resolve;
      });
      const read = client.readFile.bind(client);
      vi.spyOn(client, 'readFile').mockImplementationOnce(async (...args) => {
        started();
        await pending;
        return read(...args);
      });
      try {
        client.seedFile(oldId, '/state/session.jsonl', Buffer.from('old history'));
        client.seedFile(newId, '/state/session.jsonl', Buffer.from('new history'));
        const old = mgr.extractDirectoryFromContainer(oldId, '/state', hostDir, undefined, {
          assertCurrent() {
            if (!current) throw new Error('superseded extraction');
          },
        });
        await entered;
        current = false;
        await mgr.extractDirectoryFromContainer(newId, '/state', hostDir, undefined, {
          assertCurrent() {},
        });
        expect(readFileSync(join(hostDir, 'session.jsonl'), 'utf-8')).toBe('new history');
        // Old collection still has its own staging; the new mirror did not remove it.
        expect(
          readdirSync(root).filter((entry) => entry.startsWith('.autopod-owned-extract-')),
        ).toHaveLength(1);
        release();
        await expect(old).rejects.toThrow('superseded extraction');
        expect(readFileSync(join(hostDir, 'session.jsonl'), 'utf-8')).toBe('new history');
        expect(readdirSync(root)).toEqual(['current']);
      } finally {
        release();
        rmSync(root, { recursive: true, force: true });
      }
    });

    it('mirrors a sandbox directory back to the host through list/read', async () => {
      const hostDir = mkdtempSync(join(tmpdir(), 'sandbox-extract-'));
      const client = new FakeSandboxApiClient();
      const mgr = new SandboxContainerManager(client, logger);
      const id = await mgr.spawn(baseConfig);

      try {
        writeFileSync(join(hostDir, 'stale.txt'), 'delete me');
        mkdirSync(join(hostDir, 'node_modules'));
        writeFileSync(join(hostDir, 'node_modules', 'local-cache.txt'), 'keep excluded');

        client.seedFile(id, '/mnt/worktree/README.md', Buffer.from('hello'));
        client.seedFile(id, '/mnt/worktree/src/index.ts', Buffer.from('console.log("hi");'));
        client.seedFile(id, '/mnt/worktree/node_modules/left-pad.js', Buffer.from('skip'));

        await mgr.extractDirectoryFromContainer(id, '/mnt/worktree', hostDir, ['node_modules']);

        expect(readFileSync(join(hostDir, 'README.md'), 'utf-8')).toBe('hello');
        expect(readFileSync(join(hostDir, 'src', 'index.ts'), 'utf-8')).toBe('console.log("hi");');
        expect(existsSync(join(hostDir, 'stale.txt'))).toBe(false);
        expect(existsSync(join(hostDir, 'node_modules', 'left-pad.js'))).toBe(false);
        expect(readFileSync(join(hostDir, 'node_modules', 'local-cache.txt'), 'utf-8')).toBe(
          'keep excluded',
        );
      } finally {
        rmSync(hostDir, { recursive: true, force: true });
      }
    });

    it('preserves executable modes reported by the sandbox file API', async () => {
      const hostDir = mkdtempSync(join(tmpdir(), 'sandbox-extract-mode-'));
      const client = new FakeSandboxApiClient();
      const mgr = new SandboxContainerManager(client, logger);
      const id = await mgr.spawn(baseConfig);

      try {
        client.seedFile(id, '/mnt/worktree/run.sh', Buffer.from('#!/bin/sh\n'), 0o755);

        await mgr.extractDirectoryFromContainer(id, '/mnt/worktree', hostDir);

        expect(statSync(join(hostDir, 'run.sh')).mode & 0o777).toBe(0o755);
      } finally {
        rmSync(hostDir, { recursive: true, force: true });
      }
    });

    it.each([
      false,
      true,
    ])('round-trips runtime state through extract and next spawn guarded=%s', async (guarded) => {
      const hostDir = mkdtempSync(join(tmpdir(), 'sandbox-runtime-state-'));
      const client = new FakeSandboxApiClient();
      const mgr = new SandboxContainerManager(client, logger);
      const firstId = await mgr.spawn(baseConfig);
      const containerPath = '/home/autopod/.codex/sessions';
      const rolloutPath = `${containerPath}/2026/07/12/rollout-thread-123.jsonl`;

      try {
        client.seedFile(firstId, rolloutPath, Buffer.from('{"type":"session_meta"}\n'));

        await mgr.extractDirectoryFromContainer(
          firstId,
          containerPath,
          hostDir,
          undefined,
          guarded ? { signal: new AbortController().signal, assertCurrent() {} } : undefined,
        );
        const secondId = await mgr.spawn({
          ...baseConfig,
          volumes: [{ host: hostDir, container: containerPath }],
        });

        expect(client.sandboxes.get(secondId)?.files.get(rolloutPath)?.toString('utf-8')).toBe(
          '{"type":"session_meta"}\n',
        );
      } finally {
        rmSync(hostDir, { recursive: true, force: true });
      }
    });
  });

  describe('withAzureClient', () => {
    it('constructs a manager backed by the Azure adapter', () => {
      const mgr = SandboxContainerManager.withAzureClient(
        { subscriptionId: 'sub', resourceGroup: 'rg', location: 'swedencentral' },
        logger,
      );
      expect(mgr).toBeInstanceOf(SandboxContainerManager);
    });

    it('exposes the AzureSandboxApiClient as the default backend', () => {
      const client = new AzureSandboxApiClient(
        { subscriptionId: 'sub', resourceGroup: 'rg', location: 'swedencentral' },
        logger,
      );
      expect(client).toBeInstanceOf(AzureSandboxApiClient);
    });
  });
});

function normalizeSandboxPath(pathname: string): string {
  const normalized = pathname.split('/').filter(Boolean).join('/');
  return normalized ? `/${normalized}` : '/';
}

function relativeSandboxPath(parent: string, child: string): string {
  const relative = posix.relative(normalizeSandboxPath(parent), normalizeSandboxPath(child));
  return relative && !relative.startsWith('..') ? relative : '';
}

it('captures actual sandbox cgroup limits without substituting spawn hints or inventing image identity', async () => {
  const client = new FakeSandboxApiClient(() => ({
    exitCode: 0,
    stdout: '{"memoryLimitBytes":2147483648,"cpuLimit":0.5}',
    stderr: '',
  }));
  const manager: ContainerManager = new SandboxContainerManager(client, logger);
  const id = await manager.spawn({
    image: 'example.azurecr.io/test:latest',
    podId: 'metadata',
    env: {},
    memoryBytes: 4 * 1024 ** 3,
  });
  expect(await manager.getExecutionMetadata?.(id)).toEqual({
    imageDigest: null,
    memoryLimitBytes: 2147483648,
    cpuLimit: 0.5,
    networkMode: null,
  });
  expect(client.execCalls.at(-1)?.command.slice(0, 2)).toEqual(['node', '-e']);
});

it('reads the observed sandbox allocation after restart when the VM has no cgroup limits', async () => {
  const requests: string[] = [];
  const client = new AzureSandboxApiClient(
    {
      subscriptionId: 'sub-1',
      resourceGroup: 'rg-1',
      location: 'northeurope',
      sandboxGroup: 'group-1',
      assumeGroupExists: true,
      credential: {
        async getToken() {
          return { token: 'fixture-token' };
        },
      },
      retry: { maxAttempts: 1 },
      fetch: async (input, init) => {
        requests.push(`${init?.method} ${new URL(input).pathname}`);
        const body =
          init?.method === 'GET'
            ? {
                id: 'sandbox-observed',
                state: 'Running',
                resources: { cpu: '2000m', memory: '4096Mi', disk: '40960Mi' },
              }
            : { exitCode: 0, stdout: '{"memoryLimitBytes":null,"cpuLimit":null}', stderr: '' };
        return new Response(JSON.stringify(body), { status: 200 });
      },
    },
    logger,
  );
  const manager = new SandboxContainerManager(client, logger);
  expect(await manager.getExecutionMetadata('sandbox-observed')).toEqual({
    imageDigest: null,
    memoryLimitBytes: 4294967296,
    cpuLimit: 2,
    networkMode: null,
  });
  expect(requests.some((request) => request.endsWith('/sandboxes/sandbox-observed'))).toBe(true);
});

it.each([
  false,
  true,
])('retains stricter cgroup limits when allocation lookup fails=%s', async (fails) => {
  const client = Object.assign(
    new FakeSandboxApiClient(() => ({
      exitCode: 0,
      stdout: '{"memoryLimitBytes":2147483648,"cpuLimit":0.5}',
      stderr: '',
    })),
    {
      getResourceAllocation: async () => {
        if (fails) throw new Error('provider unavailable');
        return { memoryLimitBytes: 4294967296, cpuLimit: 2 };
      },
    },
  );
  const manager = new SandboxContainerManager(client, logger);
  const id = await manager.spawn({
    image: 'example.azurecr.io/test:latest',
    podId: 'strict-limits',
    env: {},
  });
  expect(await manager.getExecutionMetadata(id)).toEqual({
    imageDigest: null,
    memoryLimitBytes: 2147483648,
    cpuLimit: 0.5,
    networkMode: null,
  });
});

it.each([
  'pinned',
  'tag',
  'wrong-sandbox',
  'wrong-disk',
  'wrong-digest',
  'not-ready',
  'missing-reference',
])('records only provider-linked immutable image identity: %s', async (scenario) => {
  const digest = `sha256:${'a'.repeat(64)}`;
  const client = new AzureSandboxApiClient(
    {
      subscriptionId: 'sub',
      resourceGroup: 'rg',
      location: 'northeurope',
      assumeGroupExists: true,
      credential: {
        async getToken() {
          return { token: 'fixture' };
        },
      },
      retry: { maxAttempts: 1 },
      fetch: async (input, init) => {
        const isDisk = new URL(input).pathname.includes('/diskimages/');
        const body =
          init?.method === 'POST'
            ? { exitCode: 0, stdout: '{}', stderr: '' }
            : isDisk
              ? {
                  id: scenario === 'wrong-disk' ? 'different-disk' : 'actual-disk',
                  status: { state: scenario === 'not-ready' ? 'Creating' : 'Ready' },
                  image: {
                    base:
                      scenario === 'tag'
                        ? 'registry.test/image:latest'
                        : `registry.test/image@${digest}`,
                  },
                  labels: {
                    managedBy: 'autopod',
                    sourceDigest: scenario === 'wrong-digest' ? `sha256:${'b'.repeat(64)}` : digest,
                  },
                }
              : {
                  id: scenario === 'wrong-sandbox' ? 'different-sandbox' : 'actual-sandbox',
                  state: 'Running',
                  resources: { cpu: '2000m', memory: '4096Mi' },
                  ...(scenario === 'missing-reference'
                    ? {}
                    : { sourcesRef: { diskImage: { id: 'actual-disk' } } }),
                };
        return new Response(JSON.stringify(body), { status: 200 });
      },
    },
    logger,
  );
  const manager = new SandboxContainerManager(client, logger);
  expect((await manager.getExecutionMetadata('actual-sandbox')).imageDigest).toBe(
    scenario === 'pinned' ? digest : null,
  );
});
