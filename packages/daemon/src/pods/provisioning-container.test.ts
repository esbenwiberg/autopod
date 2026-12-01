import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SandboxApiClient } from '../containers/sandbox-api-client.js';
import { SandboxContainerManager } from '../containers/sandbox-container-manager.js';
import { createProvisioningFixture } from '../test-utils/provisioning-helpers.js';
import { reconcileSandboxSessions } from './reconciler.js';
import { SandboxOrphanReaper } from './sandbox-orphan-reaper.js';
import { SandboxTerminalReaper } from './sandbox-terminal-reaper.js';

const fixtures: ReturnType<typeof createProvisioningFixture>[] = [];
function fixture(disk = false) {
  const f = createProvisioningFixture(disk);
  fixtures.push(f);
  return f;
}
afterEach(() => {
  vi.restoreAllMocks();
  for (const f of fixtures.splice(0).reverse()) f.close();
});

function sandboxFixture() {
  const f = fixture(true);
  f.profiles.update('test-profile', { executionTarget: 'sandbox' });
  f.profiles.setWarmImage(
    'test-profile',
    'example.azurecr.io/autopod/test:warm',
    new Date().toISOString(),
  );
  f.podRepo.update('prepare', { executionTarget: 'sandbox' });
  const worktreePath = join(f.directory, 'workspace');
  mkdirSync(worktreePath);
  writeFileSync(join(worktreePath, 'readme.txt'), 'offline test source');
  vi.mocked(f.worktreeManager.create).mockResolvedValueOnce({
    worktreePath,
    bareRepoPath: join(f.directory, 'bare.git'),
    startCommitSha: 'a'.repeat(40),
  });
  const client = {
    createSandbox: vi.fn<SandboxApiClient['createSandbox']>().mockResolvedValue('exact-sandbox'),
    writeFile: vi.fn<SandboxApiClient['writeFile']>().mockResolvedValue(undefined),
    exec: vi.fn<SandboxApiClient['exec']>().mockResolvedValue({
      stdout: '',
      stderr: '',
      exitCode: 0,
    }),
    getStatus: vi.fn<SandboxApiClient['getStatus']>().mockResolvedValue('unknown'),
    destroy: vi.fn<SandboxApiClient['destroy']>().mockResolvedValue(undefined),
    listSandboxes: vi.fn().mockResolvedValue([
      {
        id: 'exact-sandbox',
        createdAt: '2020-01-01T00:00:00Z',
        labels: { podId: 'prepare', managedBy: 'autopod' },
      },
    ]),
  };
  const manager = new SandboxContainerManager(client as unknown as SandboxApiClient, f.deps.logger);
  vi.mocked(f.cm.spawn).mockImplementation((config) => manager.spawn(config));
  return { f, client, manager, worktreePath };
}

describe('provisioning container', () => {
  it.each([
    { boundary: 'create reply', priorWorktree: false, priorContainer: false },
    { boundary: 'upload', priorWorktree: false, priorContainer: false },
    { boundary: 'upload', priorWorktree: true, priorContainer: false },
    { boundary: 'upload', priorWorktree: true, priorContainer: true },
  ] as const)('holds startup at $boundary (prior worktree=$priorWorktree, prior pointer=$priorContainer)', async ({
    boundary,
    priorWorktree,
    priorContainer,
  }) => {
    const { f, client, manager, worktreePath } = sandboxFixture();
    const recordedWorktree = priorWorktree ? worktreePath : null;
    const recordedContainer = priorContainer ? 'exact-sandbox' : null;
    const entered = Promise.withResolvers<void>();
    const createReply = Promise.withResolvers<string>();
    const upload = Promise.withResolvers<void>();
    if (boundary === 'upload') {
      client.writeFile.mockImplementationOnce(() => {
        entered.resolve();
        return upload.promise;
      });
    } else {
      client.createSandbox.mockImplementationOnce(() => {
        entered.resolve();
        return createReply.promise;
      });
    }
    // Leave the old daemon at an unresolved I/O operation while reopening its DB.
    const pending = f.manager().processPod('prepare');
    await Promise.race([pending, entered.promise]);
    // Some legacy/explicit recovery paths can arrive at provisioning with
    // an existing pointer; it is not proof the interrupted setup finished.
    if (recordedWorktree || recordedContainer)
      f.podRepo.update('prepare', {
        worktreePath: recordedWorktree,
        containerId: recordedContainer,
      });
    const { pods } = f.reopen();
    const ledger = pods.sandboxStartupRetries;
    if (!ledger) throw new Error('Missing durable startup ledger');
    expect(ledger.recoverInterrupted()).toBe(1);
    const startup = ledger.state('prepare');
    expect(startup).toMatchObject({
      executedCount: 1,
      latest: { outcome: 'unknown', measuredDurationMs: null },
    });
    const queuedRuns: Promise<void>[] = [];
    const reopenedManager = f.manager();
    const enqueueSession = vi.fn((id: string) => {
      queuedRuns.push(Promise.resolve().then(() => reopenedManager.processPod(id)));
    });
    const preserveWorkspace = vi.fn();
    const quiesceSandboxAgent = vi.fn();
    const suspendSandbox = vi.fn();
    const deps = {
      podRepo: pods,
      eventBus: f.deps.eventBus,
      sandboxContainerManager: manager,
      preserveWorkspace,
      quiesceSandboxAgent,
      suspendSandbox,
      enqueueSession,
      logger: f.deps.logger,
    };
    const orphanReaper = new SandboxOrphanReaper(deps);
    await orphanReaper.runSweep();
    await reconcileSandboxSessions(deps);
    await Promise.all(queuedRuns);
    const held = pods.getOrThrow('prepare');
    await reconcileSandboxSessions(deps);
    await orphanReaper.runSweep();
    await new SandboxTerminalReaper(deps).runSweep();
    expect(pods.getOrThrow('prepare')).toEqual(held);
    expect(held).toMatchObject({
      status: priorWorktree || priorContainer ? 'provisioning' : 'failed',
      // A separate receipt is required for a newly allocated ID that has
      // not yet become a usable pod pointer.
      containerId: recordedContainer,
      worktreePath: recordedWorktree,
      failureReason: expect.stringContaining(
        priorContainer ? 'recorded sandbox exact-sandbox' : 'allocation is unverified',
      ),
      lastRecoveryTrigger: 'restart',
    });
    expect(ledger.state('prepare')).toEqual(startup);
    await expect(reopenedManager.resumePod('prepare')).rejects.toMatchObject({
      code:
        priorWorktree || priorContainer ? 'INVALID_STATE' : 'TASK_RETRY_RECONCILIATION_REQUIRED',
    });
    await expect(reopenedManager.revalidateSession('prepare', { force: true })).rejects.toThrow(
      priorWorktree || priorContainer ? 'status provisioning' : 'no worktree',
    );
    expect(enqueueSession).not.toHaveBeenCalled();
    expect(f.worktreeManager.create).toHaveBeenCalledTimes(1);
    expect(client.createSandbox).toHaveBeenCalledTimes(1);
    expect(client.destroy).not.toHaveBeenCalled();
    expect(client.getStatus).not.toHaveBeenCalled();
    expect(preserveWorkspace).not.toHaveBeenCalled();
    expect(quiesceSandboxAgent).not.toHaveBeenCalled();
    expect(suspendSandbox).not.toHaveBeenCalled();
    expect(f.ctx.runtime.spawn).not.toHaveBeenCalled();
    expect(f.ctx.runtime.resume).not.toHaveBeenCalled();
  });
  it('leaves the usable pointer unset when upload and cleanup both fail', async () => {
    const { f, client, manager } = sandboxFixture();
    client.writeFile.mockRejectedValueOnce(new Error('Synthetic upload failure'));
    client.destroy.mockRejectedValueOnce(new Error('Synthetic cleanup failure'));
    await f.manager().processPod('prepare');
    expect(f.pod()).toMatchObject({
      status: 'failed',
      containerId: null,
      worktreePath: null,
      failureReason: expect.stringContaining('Synthetic upload failure'),
    });
    expect(client.destroy).toHaveBeenCalledExactlyOnceWith('exact-sandbox');
    await new SandboxOrphanReaper({
      podRepo: f.podRepo,
      sandboxContainerManager: manager,
      logger: f.deps.logger,
    }).runSweep();
    expect(client.destroy).toHaveBeenCalledTimes(1);
    expect(client.createSandbox).toHaveBeenCalledTimes(1);
    expect(f.ctx.runtime.spawn).not.toHaveBeenCalled();
  });
  it('does not publish a usable ID before ordinary workspace setup completes', async () => {
    const { f, client } = sandboxFixture();
    const claims: Array<string | null> = [];
    client.writeFile.mockImplementation(async () => {
      claims.push(f.pod().containerId);
    });
    const result = await f.container();
    expect(result.kind).toBe('ready');
    if (result.kind !== 'ready') throw new Error('Expected successful provisioning');
    expect(result.containerId).toBe('exact-sandbox');
    expect(claims.length).toBeGreaterThan(0);
    expect(new Set(claims)).toEqual(new Set([null]));
    expect(f.pod()).toMatchObject({ status: 'provisioning', containerId: null });
    await f.population();
    expect(f.pod()).toMatchObject({ status: 'running', containerId: 'exact-sandbox' });
    expect(client.createSandbox).toHaveBeenCalledTimes(1);
    expect(client.destroy).not.toHaveBeenCalled();
  });
  it('uses one retained provider namespace for the container and bridge, not task identity', async () => {
    const f = fixture();
    const repo = f.podRepo.retainedCheckpoints;
    if (!repo) throw new Error('Missing custody repository');
    vi.spyOn(repo, 'providerIdentity').mockReturnValue('prepare-retained-fixture');
    f.profiles.update('test-profile', {
      networkPolicy: { enabled: true, mode: 'allow-all', allowedHosts: [] },
    });
    const gateway = vi.fn(async () => '172.18.0.1');
    const build = vi.fn<NonNullable<typeof f.captured.networkManager>['buildNetworkConfig']>(
      async () => ({ networkName: 'autopod-prepare-retained-fixture', firewallScript: 'fixture' }),
    );
    f.captured.networkManager = { getGatewayIp: gateway, buildNetworkConfig: build };
    await f.container();
    expect(gateway).toHaveBeenCalledWith('prepare-retained-fixture');
    expect(build.mock.calls[0]?.[4]).toBe('prepare-retained-fixture');
    expect(f.cm.spawn).toHaveBeenCalledWith(
      expect.objectContaining({
        podId: 'prepare',
        resourceIdentity: 'prepare-retained-fixture',
        networkName: 'autopod-prepare-retained-fixture',
        env: expect.objectContaining({ POD_ID: 'prepare' }),
      }),
    );
  });
  it('mounts private runtime state and preserves preview ports without agent credentials in spawn env', async () => {
    const f = fixture();
    const result = await f.container();
    expect(result.containerManager).toBe(f.cm);
    const config = vi.mocked(f.cm.spawn).mock.calls[0]?.[0];
    expect(config).toMatchObject({
      podId: 'prepare',
      ports: [{ container: 3000, host: 32123 }],
      env: { POD_ID: 'prepare', PREVIEW_URL: 'http://127.0.0.1:32123' },
    });
    expect(config?.volumes).toContainEqual(
      expect.objectContaining({ host: `${f.directory}/claude/prepare` }),
    );
    expect(config?.env).not.toHaveProperty('ANTHROPIC_API_KEY');
    expect(f.ctx.runtime.spawn).not.toHaveBeenCalled();
  });
  it.each([
    ['local', null, 10 * 1024 ** 3],
    ['local', 6, 6 * 1024 ** 3],
    // A legacy sandbox pod with no size leaves the bundle to the manager's configured
    // default (L) instead of requesting the 10 GiB Docker default.
    ['sandbox', null, undefined],
    // An explicit size is passed through unchanged, so the manager selects or refuses it.
    ['sandbox', 16, 16 * 1024 ** 3],
  ] as const)('requests %s memory %s GB as %s bytes', async (target, containerMemoryGb, memoryBytes) => {
    const f = fixture();
    f.db.prepare('UPDATE pods SET execution_target = ? WHERE id = ?').run(target, 'prepare');
    f.profiles.update('test-profile', { executionTarget: target, containerMemoryGb });
    if (target === 'sandbox')
      f.profiles.setWarmImage(
        'test-profile',
        'ewiacr.azurecr.io/autopod/test:warm',
        new Date().toISOString(),
      );
    await f.container();
    expect(f.cm.spawn).toHaveBeenCalledTimes(1);
    const config = vi.mocked(f.cm.spawn).mock.calls[0]?.[0];
    expect(config).toBeDefined();
    expect(config?.memoryBytes).toBe(memoryBytes);
  });
  for (const phase of ['health', 'main'] as const) {
    it(`kills the started sidecar exactly once when ${phase} provisioning fails`, async () => {
      const f = fixture();
      f.profiles.update('test-profile', {
        sidecars: {
          dagger: {
            enabled: true,
            engineImageDigest: `registry.dagger.io/engine@sha256:${'a'.repeat(64)}`,
            engineVersion: 'test',
          },
        },
        networkPolicy: { enabled: true, mode: 'allow-all', allowedHosts: [] },
      });
      f.podRepo.update('prepare', { requireSidecars: ['dagger'] });
      f.captured.networkManager = {
        getGatewayIp: vi.fn(async () => '172.18.0.1'),
        buildNetworkConfig: vi.fn(async () => ({
          networkName: 'private-network',
          firewallScript: 'firewall',
        })),
      };
      const sidecars = {
        spawn: vi.fn(async () => ({ containerId: 'sidecar', name: 'dagger' })),
        waitHealthy: vi.fn(async () => {}),
        kill: vi.fn(async () => {}),
        getBridgeIp: vi.fn(async () => '172.18.0.2'),
        reconcileOrphans: vi.fn(async () => 0),
      };
      f.captured.sidecarManager = sidecars;
      const failure = new Error(`${phase} failed`);
      if (phase === 'health') sidecars.waitHealthy.mockRejectedValueOnce(failure);
      else vi.mocked(f.cm.spawn).mockRejectedValueOnce(failure);
      await expect(f.container()).rejects.toBe(failure);
      expect(sidecars.kill).toHaveBeenCalledExactlyOnceWith('sidecar');
      expect(sidecars.spawn.mock.invocationCallOrder[0]).toBeLessThan(
        sidecars.waitHealthy.mock.invocationCallOrder[0] ?? 0,
      );
      if (phase === 'health') expect(f.cm.spawn).not.toHaveBeenCalled();
      else {
        expect(f.cm.spawn).toHaveBeenCalledWith(
          expect.objectContaining({ networkName: 'private-network' }),
        );
        expect(sidecars.getBridgeIp.mock.invocationCallOrder[0]).toBeLessThan(
          vi.mocked(f.cm.spawn).mock.invocationCallOrder[0] ?? 0,
        );
      }
    });
  }
  it('cleans the authenticated reference worktree on archive failure and retains its outer-finally archive path', async () => {
    const f = fixture();
    const workspace = await f.workspace();
    if (workspace.kind !== 'ready') throw new Error('Unexpected halt');
    const failure = new Error('Archive failed');
    const archive = vi.spyOn(f.captured, 'execFileAsync').mockRejectedValueOnce(failure);
    const githubAuth = {
      resolveCredential: vi.fn(async () => ({
        token: 'synthetic-reference-key',
        username: 'test',
      })),
      getStatus: vi.fn(async () => ({ available: true as const, login: 'test', setup: 'test' })),
    };
    const owner = (await import('./provisioning-container.js')).createProvisioningContainer(
      { ...f.deps, githubAuth },
      f.captured,
    );
    await expect(
      owner.prepareContainer({
        ...workspace,
        pod: {
          ...workspace.pod,
          referenceRepos: [
            {
              url: 'https://github.com/test/reference',
              mountPath: 'reference',
              sourceProfile: 'test-profile',
            },
          ],
        },
      }),
    ).rejects.toBe(failure);
    expect(githubAuth.resolveCredential).toHaveBeenCalledOnce();
    expect(f.worktreeManager.cleanup).toHaveBeenCalledExactlyOnceWith('/tmp/worktree/abc');
    expect(f.run.stagedReferenceArchivePaths.size).toBe(1);
    expect(archive).toHaveBeenCalledWith(
      'tar',
      expect.arrayContaining(['--exclude=.git', '-czf']),
      { timeout: 60_000 },
    );
    expect(f.cm.spawn).not.toHaveBeenCalled();
  });
});
