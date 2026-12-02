import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SandboxApiClient } from './sandbox-api-client.js';
import { runSandboxObservedExec } from './sandbox-observed-exec.js';

const ok = { exitCode: 0, stdout: '', stderr: '' };
const output = {
  stdout: Buffer.from('three stages').toString('base64'),
  stderr: Buffer.from('final diagnostic').toString('base64'),
};

function fixture(options: {
  onRead(receipt: (fields?: object) => typeof ok): typeof ok | Promise<typeof ok>;
  onLaunch?: () => Promise<typeof ok>;
  onStage?: () => typeof ok;
}) {
  const stagedRoots: string[] = [];
  let root = '';
  let stopped = false;
  let reads = 0;
  let launches = 0;
  const exec = vi.fn<SandboxApiClient['exec']>(async (id, argv, rpc) => {
    expect(id).toBe('exact-sandbox');
    expect(rpc?.singleAttempt).toBe(true);
    rpc?.beforeSend?.();
    if (argv[3]?.includes('os.mkdir')) {
      root = argv[4] ?? '';
      stagedRoots.push(root);
      return options.onStage?.() ?? ok;
    }
    if (argv.at(-1) === '--detach') {
      launches++;
      expect(argv[2]).toBe(`${root}/supervisor.py`);
      return options.onLaunch ? options.onLaunch() : ok;
    }
    if (argv[3]?.includes('.touch(')) {
      stopped = true;
      expect(argv.at(-1)).toBe(`${root}/stop`);
    }
    if (argv[3]?.includes('read_text')) {
      expect(argv.at(-1)).toBe(`${root}/state.json`);
      reads++;
      return options.onRead((fields = {}) => ({
        ...ok,
        stdout: JSON.stringify({
          execId: root.slice('/run/autopod-goal-exec-'.length),
          observedExit: true,
          exitCode: 0,
          timedOut: false,
          output,
          ...fields,
        }),
      }));
    }
    return ok;
  });
  return {
    client: { supportsBoundedExec: true, exec },
    stagedRoots,
    get stopped() {
      return stopped;
    },
    get launches() {
      return launches;
    },
    get reads() {
      return reads;
    },
  };
}

const never = () => new Promise<never>(() => {});
const command = ['sh', '-c', 'printf fixture'];
afterEach(() => vi.useRealTimers());

const forbidden = () =>
  Object.assign(new Error('untrusted response'), {
    transport: { failure: 'unknown', responseStatus: 403 },
  });

describe('observed Sandbox exec', () => {
  it('retries a staging 403 on a fresh path, then launches exactly once', async () => {
    vi.useFakeTimers();
    let stages = 0;
    const f = fixture({
      onStage: () => {
        if (++stages === 1) throw forbidden();
        return ok;
      },
      onRead: (receipt) => receipt(),
    });
    const result = runSandboxObservedExec(f.client, 'exact-sandbox', command, { timeout: 2000 });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await result).toMatchObject({ exitCode: 0, stdout: 'three stages' });
    expect(f.stagedRoots).toHaveLength(2);
    expect(new Set(f.stagedRoots).size).toBe(2);
    expect(f.launches).toBe(1);
    expect(f.stopped).toBe(false);
  });

  it('returns non-dispatch when both staging attempts are refused', async () => {
    vi.useFakeTimers();
    const f = fixture({
      onStage: () => {
        throw forbidden();
      },
      onRead: (receipt) => receipt(),
    });
    const pending = runSandboxObservedExec(f.client, 'exact-sandbox', command, { timeout: 2000 });
    const checked = expect(pending).rejects.toMatchObject({
      code: 'EXEC_NOT_DISPATCHED',
      nonDispatch: { boundary: 'wrapper-staging' },
      message: expect.stringContaining('HTTP 403'),
    });
    await vi.advanceTimersByTimeAsync(1_000);
    await checked;
    expect(f.stagedRoots).toHaveLength(2);
    expect(f.launches).toBe(0);
    expect(f.stopped).toBe(false);
  });

  it.each([
    'deadline',
    'ownership',
  ] as const)('does not restage or launch across the %s fence', async (fence) => {
    vi.useFakeTimers();
    const started = Date.now();
    const f = fixture({
      onStage: () => {
        throw forbidden();
      },
      onRead: (receipt) => receipt(),
    });
    const pending = runSandboxObservedExec(f.client, 'exact-sandbox', command, {
      timeout: fence === 'deadline' ? 1000 : 2000,
      assertCurrent() {
        if (fence === 'ownership' && Date.now() > started) throw new Error('No longer the owner');
      },
    });
    const outcome = pending.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await outcome).toMatchObject(
      fence === 'deadline'
        ? { code: 'EXEC_NOT_DISPATCHED' }
        : { execution: { cause: 'cancelled' } },
    );
    expect(f.stagedRoots).toHaveLength(1);
    expect(f.launches).toBe(0);
    expect(f.reads).toBe(0);
    expect(f.stopped).toBe(false);
  });

  it('does not retry a 403 after the supervisor launch was attempted', async () => {
    const f = fixture({
      onLaunch: async () => {
        throw forbidden();
      },
      onRead: (receipt) => receipt(),
    });
    await expect(
      runSandboxObservedExec(f.client, 'exact-sandbox', command, {}),
    ).resolves.toMatchObject({ exitCode: 0 });
    expect(f.stagedRoots).toHaveLength(1);
    expect(f.launches).toBe(1);
  });
  it('reconciles a lost launch acknowledgement and read, including both output streams and a signal exit', async () => {
    vi.useFakeTimers();
    let reads = 0;
    const f = fixture({
      onLaunch: async () => {
        throw new Error('lost acknowledgement');
      },
      onRead: (receipt) => {
        if (++reads === 1) throw new Error('read unavailable');
        return receipt({ exitCode: -15 });
      },
    });
    const outcome = runSandboxObservedExec(f.client, 'exact-sandbox', command, { timeout: 1000 });
    await vi.advanceTimersByTimeAsync(250);
    expect(await outcome).toEqual({
      stdout: 'three stages',
      stderr: 'final diagnostic',
      exitCode: 143,
    });
    expect(f.launches).toBe(1);
    expect(f.stopped).toBe(false);
  });

  it.each([
    ['mismatched identity', { execId: 'different-execution' }],
    ['missing output', { output: undefined }],
    ['invalid base64', { output: { stdout: '!!!!', stderr: '' } }],
    ['oversized output', { output: { stdout: 'a'.repeat(88000), stderr: '' } }],
    ['missing timeout flag', { timedOut: undefined }],
  ] as const)('never returns a normal result from an invalid receipt: %s', async (_name, fields) => {
    const f = fixture({ onRead: (receipt) => receipt(fields) });
    await expect(
      runSandboxObservedExec(f.client, 'exact-sandbox', command, {}),
    ).rejects.toMatchObject({
      execution: { cause: 'cancelled' },
    });
    expect(f.stopped).toBe(true);
    expect(f.launches).toBe(1);
  });

  it('keeps cleanup-only signal and transport evidence separate after read retries are exhausted', async () => {
    vi.useFakeTimers();
    let reads = 0;
    const f = fixture({
      onRead: (receipt) => {
        if (++reads <= 3)
          throw Object.assign(new Error('untrusted-message'), {
            transport: { failure: reads === 1 ? 'network' : 'timeout' },
          });
        return receipt({ exitCode: -15 });
      },
    });
    const result = runSandboxObservedExec(f.client, 'exact-sandbox', command, {
      timeout: 4000,
    }).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(500);
    expect(await result).toMatchObject({
      message: expect.stringContaining('Supervisor receipt read unavailable (network)'),
      execution: { cleanup: 'confirmed', observedExitCode: 143 },
    });
    expect(f.reads).toBe(4);
    expect(f.stopped).toBe(true);
    expect(f.launches).toBe(1);
  });

  it('bounds a hung read and never treats a receipt read after deadline/STOP as completion', async () => {
    vi.useFakeTimers();
    let reads = 0;
    const f = fixture({ onRead: (receipt) => (++reads === 1 ? never() : receipt()) });
    const result = runSandboxObservedExec(f.client, 'exact-sandbox', command, {
      timeout: 1000,
    }).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(1000);
    expect(await result).toMatchObject({
      execution: { cause: 'timeout', cleanup: 'confirmed', observedExitCode: 0 },
    });
    expect(f.stopped).toBe(true);
    expect(f.launches).toBe(1);
  });

  it('preserves a supervisor timeout receipt even if further reads would be unavailable', async () => {
    let reads = 0;
    const f = fixture({
      onRead: (receipt) => {
        if (++reads > 1) throw new Error('lost observation');
        return receipt({ timedOut: true, exitCode: -15 });
      },
    });
    await expect(
      runSandboxObservedExec(f.client, 'exact-sandbox', command, {}),
    ).rejects.toMatchObject({
      execution: { cause: 'timeout', cleanup: 'confirmed', observedExitCode: 143 },
    });
    expect(f.stopped).toBe(false);
    expect(f.reads).toBe(1);
    expect(f.launches).toBe(1);
  });

  it('rejects an exact successful receipt returned after ownership changed', async () => {
    let current = true;
    const f = fixture({
      onRead: (receipt) => {
        current = false;
        return receipt();
      },
    });
    await expect(
      runSandboxObservedExec(f.client, 'exact-sandbox', command, {
        assertCurrent() {
          if (!current) throw new Error('ownership revoked');
        },
      }),
    ).rejects.toMatchObject({
      execution: { cause: 'cancelled', cleanup: 'confirmed', observedExitCode: 0 },
    });
    expect(f.stopped).toBe(true);
    expect(f.launches).toBe(1);
  });

  it('fences a launch delayed in authorization beyond its send deadline', async () => {
    vi.useFakeTimers();
    let release = () => {};
    const auth = new Promise<void>((resolve) => {
      release = resolve;
    });
    let sent = 0;
    let expired = false;
    const exec = vi.fn<SandboxApiClient['exec']>(async (_id, argv, rpc) => {
      if (argv.at(-1) === '--detach') {
        await auth;
        try {
          rpc?.beforeSend?.();
        } catch (error) {
          expired = true;
          throw error;
        }
        sent++;
      }
      return argv[3]?.includes('read_text') ? { ...ok, stdout: 'null' } : ok;
    });
    const result = runSandboxObservedExec(
      { supportsBoundedExec: true, exec },
      'exact-sandbox',
      command,
      { timeout: 10000 },
    ).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(5000);
    release();
    await vi.advanceTimersByTimeAsync(10000);
    expect(await result).toMatchObject({
      message: expect.stringContaining('Supervisor launch acknowledgement unavailable'),
      execution: { cause: 'timeout', cleanup: 'unverified' },
    });
    expect(expired).toBe(true);
    expect(sent).toBe(0);
    expect(exec.mock.calls.filter(([, argv]) => argv.at(-1) === '--detach')).toHaveLength(1);
  });
});
