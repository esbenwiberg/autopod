import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveLaunch } from '../configuration/launch-resolver.js';
import { createTestConfiguration } from '../test-utils/configuration-helpers.js';
import { createProvisioningFixture } from '../test-utils/provisioning-helpers.js';
import { PREPARATION_SOURCE_PROBE } from './repository-preparation.js';
import { createResourcePreview } from './resource-preview.js';

const fixtures: ReturnType<typeof createProvisioningFixture>[] = [];
afterEach(() => {
  for (const f of fixtures.splice(0).reverse()) f.close();
});
async function workspace(command: string | null, exitCode = 0) {
  const f = createProvisioningFixture();
  fixtures.push(f);
  f.podRepo.update('prepare', { options: { ...f.pod().options, agentMode: 'interactive' } });
  const input = await f.container();
  const { services } = createTestConfiguration(f.db);
  const config = await resolveLaunch(
    {
      repositoryId: 'repo-a',
      task: 'Workspace',
      overrides: {
        repositorySetup: {
          prepareCommand: command,
          buildWorkDir: 'client',
          buildTimeout: 120,
          validationSetupCommand: 'validation-only',
        },
      },
    },
    services,
  );
  f.db
    .prepare(
      "UPDATE pods SET execution_target='sandbox', launch_config_digest=? WHERE id='prepare'",
    )
    .run(config.digest);
  Object.assign(input, { launchConfig: config, pod: f.pod() });
  const old = vi.mocked(f.cm.execInContainer).getMockImplementation();
  vi.mocked(f.cm.execInContainer).mockImplementation(async (...args) => {
    if (args[1][2] === PREPARATION_SOURCE_PROBE)
      return {
        exitCode: 0,
        stderr: '',
        stdout: JSON.stringify({ head: 'a'.repeat(40), fingerprint: 'b'.repeat(64) }),
      };
    if (!old) throw new Error('Missing fixture adapter');
    return old(...args);
  });
  const install = vi.fn<NonNullable<typeof input.containerManager.execObserved>>(
    async (_id, argv, opts) => {
      opts.assertCurrent?.();
      expect(f.pod()).toMatchObject({ status: 'provisioning', containerId: null });
      expect(argv.join(' ')).toContain('npm ci');
      expect(argv.join(' ')).not.toContain('validation-only');
      expect(opts).toMatchObject({
        cwd: '/workspace/client',
        timeout: 120000,
        requireObservedExit: true,
        maxOutputBytes: 65536,
      });
      return { exitCode, stdout: '', stderr: exitCode ? 'lockfile mismatch' : '' };
    },
  );
  input.containerManager.execObserved = install;
  return { f, input, install };
}
describe('fresh interactive sandbox preparation', () => {
  it('runs the frozen command once before publication and leaves an inspectable workspace', async () => {
    const { f, install } = await workspace('npm ci');
    await expect(f.session()).resolves.toEqual({ kind: 'halted' });
    expect(install).toHaveBeenCalledTimes(1);
    expect(f.pod()).toMatchObject({ status: 'running', containerId: 'container-123' });
    expect(f.effects).toContain('Workspace dependencies prepared.');
    expect(f.podRepo.interactivePreparation?.previewBlock(f.pod())).toBeNull();
    expect(f.ctx.runtime.spawn).not.toHaveBeenCalled();
  });
  it('retains the workspace after a failed command and refuses preview without retry or exposure', async () => {
    const { f, install } = await workspace('npm ci', 1);
    await expect(f.session()).resolves.toEqual({ kind: 'halted' });
    expect(f.pod()).toMatchObject({ status: 'running', containerId: 'container-123' });
    const preview = createResourcePreview(f.captured);
    expect(preview.sandboxPreviewStatus(f.pod())).toMatchObject({
      previewUrl: null,
      lastError: expect.stringContaining('lockfile mismatch'),
    });
    await expect(
      preview.startSandboxPreview(f.pod(), f.profiles.get('test-profile')),
    ).rejects.toMatchObject({ code: 'PREVIEW_PREPARATION_FAILED' });
    expect(install).toHaveBeenCalledTimes(1);
    expect(f.cm.start).not.toHaveBeenCalled();
    expect(f.cm.stop).not.toHaveBeenCalled();
  });
  it('does not fall back to validation setup when prepareCommand is unset', async () => {
    const { f, install } = await workspace(null);
    await f.session();
    expect(install).not.toHaveBeenCalled();
    expect(f.podRepo.interactivePreparation?.previewBlock(f.pod())).toBeNull();
  });
  it.each([
    'docker',
    'worker',
    'recovery',
  ] as const)('leaves %s provisioning unchanged', async (scope) => {
    const { f, input, install } = await workspace('npm ci');
    if (scope === 'docker') input.pod.executionTarget = 'local';
    else if (scope === 'worker') input.pod.options.agentMode = 'auto';
    else input.isRecovery = true;
    await f.population();
    expect(install).not.toHaveBeenCalled();
  });
  it('does not replay a previously claimed workspace install or publish a competing workspace', async () => {
    const { f, input, install } = await workspace('npm ci');
    expect(f.podRepo.interactivePreparation?.claim(input.podId, input.containerId)).toBe(true);
    await expect(f.population()).rejects.toThrow();
    expect(install).not.toHaveBeenCalled();
    expect(f.pod().status).toBe('provisioning');
  });
  it('does not publish the workspace if lifecycle ownership changed during install', async () => {
    const { f, install } = await workspace('npm ci');
    install.mockImplementationOnce(async () => {
      f.podRepo.incrementLifecycleGeneration('prepare');
      return { exitCode: 1, stdout: '', stderr: '' };
    });
    await expect(f.population()).rejects.toThrow();
    expect(f.pod().status).toBe('provisioning');
    expect(install).toHaveBeenCalledOnce();
  });
});
