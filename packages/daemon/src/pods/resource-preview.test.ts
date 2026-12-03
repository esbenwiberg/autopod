import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createResourceFixture, deferred, result } from '../test-utils/resource-helpers.js';

afterEach(() => vi.unstubAllEnvs());
function fixture() {
  vi.stubEnv('ENTRA_TENANT_ID', '00000000-0000-4000-8000-000000000001');
  vi.stubEnv('AUTOPOD_SANDBOX_NATIVE_PREVIEW_EMAILS', 'owner@example.invalid');
  const f = createResourceFixture();
  f.sandbox();
  f.db.prepare("UPDATE pods SET creator_email='owner@example.invalid' WHERE id='prepare'").run();
  f.profiles.update('test-profile', {
    hasWebUi: true,
    startCommand: 'serve',
    healthPath: '/ranking',
    buildWorkDir: 'client',
  });
  const expose = vi.fn(async () => ({ port: 3000, url: 'https://assigned.example.invalid' }));
  const remove = vi.fn(async () => {});
  f.cm.exposePort = expose;
  f.cm.unexposePort = remove;
  vi.mocked(f.cm.execInContainer).mockResolvedValue(result());
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const exit = deferred<number>();
  const started = deferred();
  const kill = vi.fn(async () => {
    exit.resolve(0);
  });
  f.cm.execStreaming = vi.fn(async () => {
    started.resolve();
    return { stdout, stderr, kill, exitCode: exit.promise };
  });
  return { ...f, expose, remove, kill, stdout, exit, started };
}

describe('native sandbox app preview', () => {
  it('coalesces concurrent starts; publishes only after exact-host readiness and stops only the preview', async () => {
    const f = fixture();
    const validationUrl = 'http://127.0.0.1:12345';
    f.podRepo.update('prepare', { previewUrl: validationUrl });
    const first = f.controls.startPreview('prepare');
    const second = f.controls.startPreview('prepare');
    await f.started.promise;
    await expect(f.controls.previewStatus('prepare')).resolves.toMatchObject({
      reachable: false,
      previewUrl: null,
    });
    expect(f.cm.execStreaming).toHaveBeenCalledWith(
      'container-123',
      expect.arrayContaining([
        'serve',
        'assigned.example.invalid',
        'http://127.0.0.1:3000/ranking',
      ]),
      expect.objectContaining({
        cwd: '/workspace/client',
        env: expect.objectContaining({
          __VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS: 'assigned.example.invalid',
        }),
      }),
    );
    f.stdout.write('waiting\nrea');
    f.stdout.write('dy\n');
    expect(await Promise.all([first, second])).toEqual(
      Array(2).fill({ previewUrl: 'https://assigned.example.invalid' }),
    );
    expect(f.expose).toHaveBeenCalledTimes(1);
    expect(f.cm.execStreaming).toHaveBeenCalledTimes(1);
    expect(f.cm.start).not.toHaveBeenCalled();
    expect(f.pod().previewUrl).toBe(validationUrl);
    await f.controls.stopPreview('prepare');
    expect(f.pod().previewUrl).toBe(validationUrl);
    expect(f.remove).toHaveBeenCalledWith('container-123', 3000);
    expect(f.kill).toHaveBeenCalledOnce();
    expect(f.cm.stop).not.toHaveBeenCalled();
  });
  it('holds a previous daemon lease for inspection instead of removing an unknown port or process', async () => {
    const f = fixture();
    f.podRepo.previewLeases?.reserve(
      'prepare',
      'prior-daemon',
      'container-123',
      f.pod().lifecycleGeneration,
      3000,
    );
    await expect(f.controls.previewStatus('prepare')).resolves.toMatchObject({
      reachable: false,
      previewUrl: null,
      lastError: expect.stringContaining('Inspect'),
    });
    await expect(f.controls.startPreview('prepare')).rejects.toMatchObject({
      code: 'PREVIEW_OWNERSHIP_UNCERTAIN',
    });
    await expect(f.controls.stopPreview('prepare')).rejects.toMatchObject({
      code: 'PREVIEW_OWNERSHIP_UNCERTAIN',
    });
    expect(f.remove).not.toHaveBeenCalled();
    expect(f.cm.stop).not.toHaveBeenCalled();
  });
  it('releases the lease after observed exit without cancelling a nonexistent process', async () => {
    const f = fixture();
    const run = f.controls.startPreview('prepare');
    await f.started.promise;
    f.stdout.write('ready\n');
    await run;
    f.kill.mockRejectedValue(new Error('no such process'));
    f.exit.resolve(0);
    await vi.waitFor(() => expect(f.podRepo.previewLeases?.held('prepare')).toBe(false));
    expect(f.remove).toHaveBeenCalledOnce();
    expect(f.kill).not.toHaveBeenCalled();
  });
  it('retires only a confirmed deleted rework sandbox, never the replacement listener', async () => {
    const f = fixture();
    const run = f.controls.startPreview('prepare');
    await f.started.promise;
    f.stdout.write('ready\n');
    await run;
    const old = f.pod();
    f.podRepo.incrementLifecycleGeneration(old.id);
    f.podRepo.update(old.id, { containerId: 'replacement' });
    vi.mocked(f.cm.kill).mockRejectedValueOnce(new Error('deletion uncertain'));
    await f.cleanup.cleanupContainer(old, 'Rework');
    expect(f.podRepo.previewLeases?.held(old.id)).toBe(true);
    await f.cleanup.cleanupContainer(old, 'Rework');
    expect(f.podRepo.previewLeases?.held(old.id)).toBe(false);
    await f.controls.stopPreview(old.id);
    expect(f.remove).not.toHaveBeenCalled();
    expect(f.kill).not.toHaveBeenCalled();
    expect(f.pod().containerId).toBe('replacement');
  });
  it('does not adopt or expose an existing app listener', async () => {
    const f = fixture();
    vi.mocked(f.cm.execInContainer).mockResolvedValue(result('', 1));
    await expect(f.controls.startPreview('prepare')).rejects.toMatchObject({
      code: 'PREVIEW_PORT_BUSY',
    });
    expect(f.expose).not.toHaveBeenCalled();
    expect(f.cm.stop).not.toHaveBeenCalled();
  });
  it('cleans up a failed startup without returning a URL or stopping the worker', async () => {
    const f = fixture();
    const run = f.controls.startPreview('prepare');
    await f.started.promise;
    f.exit.resolve(1);
    await expect(run).rejects.toMatchObject({ code: 'PREVIEW_PROCESS_EXITED' });
    await expect(f.controls.previewStatus('prepare')).resolves.toMatchObject({
      reachable: false,
      previewUrl: null,
    });
    expect(f.remove).toHaveBeenCalledOnce();
    expect(f.cm.stop).not.toHaveBeenCalled();
  });
  it('expires the port and its own process without suspending the sandbox', async () => {
    vi.useFakeTimers();
    try {
      const f = fixture();
      const run = f.controls.startPreview('prepare');
      await f.started.promise;
      f.stdout.write('ready\n');
      await run;
      await vi.advanceTimersByTimeAsync(600000);
      expect(f.remove).toHaveBeenCalledOnce();
      expect(f.kill).toHaveBeenCalledOnce();
      expect(f.cm.stop).not.toHaveBeenCalled();
      expect(f.podRepo.previewLeases?.held('prepare')).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
  it('returns a deadline error instead of opening a non-ready app', async () => {
    vi.useFakeTimers();
    try {
      const f = fixture();
      f.profiles.update('test-profile', { healthTimeout: 10 });
      const failure = expect(f.controls.startPreview('prepare')).rejects.toMatchObject({
        code: 'PREVIEW_NOT_READY',
      });
      await f.started.promise;
      await vi.advanceTimersByTimeAsync(10000);
      await failure;
      expect(f.remove).toHaveBeenCalledOnce();
      expect(f.cm.stop).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
  it.each([
    '',
    'other@example.invalid',
  ])('fails closed without the allowed pod owner, before waking a stopped container', async (allowlist) => {
    const f = fixture();
    vi.stubEnv('AUTOPOD_SANDBOX_NATIVE_PREVIEW_EMAILS', allowlist);
    vi.mocked(f.cm.getStatus).mockResolvedValue('stopped');
    await expect(f.controls.startPreview('prepare')).rejects.toMatchObject({
      code: 'PREVIEW_AUTH_REQUIRED',
    });
    expect(f.cm.start).not.toHaveBeenCalled();
    expect(f.cm.execInContainer).not.toHaveBeenCalled();
  });
});
