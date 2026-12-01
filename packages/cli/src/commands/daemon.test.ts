import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Command } from 'commander';
import { expect, it, vi } from 'vitest';
import { getToken } from '../auth/token-manager.js';
import * as config from '../config/config-store.js';
import { formatNetworkCapacity, formatPreviousRun, registerDaemonCommands } from './daemon.js';

vi.mock('../auth/token-manager.js', () => ({
  getToken: vi.fn(async () => {
    throw new Error('login-required');
  }),
}));
vi.mock('../config/config-store.js', () => ({ get: vi.fn(), set: vi.fn() }));
it('connects to public health before the first login without misreporting an outage', async () => {
  let received: { url?: string; authorization?: string } = {};
  const server = createServer((req, res) => {
    received = { url: req.url, authorization: req.headers.authorization };
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ status: 'ok', version: 'fixture' }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    const program = new Command();
    registerDaemonCommands(program);
    await program.parseAsync(['node', 'ap', 'connect', url]);
    expect(received).toEqual({ url: '/health', authorization: 'Bearer' });
    expect(config.set).toHaveBeenCalledWith('daemon', url);
    expect(getToken).not.toHaveBeenCalled();
    expect(log.mock.calls.flat().join(' ')).toContain('Connected to daemon vfixture');
  } finally {
    log.mockRestore();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it('ap health reads full diagnostics and warns about exhausted Docker network capacity', async () => {
  let receivedUrl: string | undefined;
  const server = createServer((req, res) => {
    receivedUrl = req.url;
    res.setHeader('content-type', 'application/json');
    res.end(
      JSON.stringify({
        status: 'degraded',
        version: 'fixture',
        docker: {
          connected: true,
          networks: {
            checkedAt: '2026-01-01T00:00:00.000Z',
            severity: 'critical',
            addressPools: { source: 'builtin-default', capacity: 31, used: 31, free: 0 },
            podNetworks: {
              total: 30,
              retained: 19,
              attached: 4,
              unattached: 26,
              reclaimable: 0,
              blocked: 7,
              unknown: 0,
            },
            reclaimableHeadroom: 0,
          },
        },
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    const program = new Command();
    registerDaemonCommands(program);
    await program.parseAsync(['node', 'ap', 'health', '--url', url]);
    expect(receivedUrl).toBe('/health?detail=full');
    const output = log.mock.calls.flat().join('\n');
    expect(output).toContain('CRITICAL');
    expect(output).toContain('30 autopod (19 retained, 4 attached, 0 reclaimable, 7 blocked)');
    expect(output).toContain('31/31 pool subnets used (builtin-default)');
    expect(output).toContain('HOST_NETWORK_CAPACITY');
  } finally {
    log.mockRestore();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it('formats network capacity only when the daemon reports it', () => {
  expect(formatNetworkCapacity({ status: 'ok', version: 'old' })).toBeNull();
  expect(
    formatNetworkCapacity({ status: 'ok', version: 'x', docker: { networks: { error: 'nope' } } }),
  ).toContain('unavailable');
});

it('reports how the previous daemon process ended only when the daemon records it', () => {
  const previousRun = {
    startedAt: '2026-12-01T10:58:00.000Z',
    lastSeenAt: '2026-12-01T11:28:40.000Z',
    rssBytes: 15 * 1024 ** 3,
    hostMemoryBytes: 16 * 1024 ** 3,
  };
  const health = (ended: 'stopped' | 'unexpected') => ({
    status: 'ok',
    version: 'x',
    process: { rssBytes: 1, hostMemoryBytes: 2, previousRun: { ...previousRun, ended } },
  });
  expect(formatPreviousRun({ status: 'ok', version: 'old' })).toBeNull();
  expect(
    formatPreviousRun({
      status: 'ok',
      version: 'x',
      process: { rssBytes: 1, hostMemoryBytes: 2, previousRun: null },
    }),
  ).toBeNull();
  expect(formatPreviousRun(health('stopped'))).toBe(
    'Previous run: stopped on request at 2026-12-01T11:28:40.000Z',
  );
  const unexpected = formatPreviousRun(health('unexpected'));
  expect(unexpected).toContain('ENDED UNEXPECTEDLY');
  expect(unexpected).toContain(
    'last seen 2026-12-01T11:28:40.000Z using 15.0 of 16.0 GiB host memory',
  );
});

it('release-retained-networks dry-runs by default and applies only with --apply', async () => {
  const requests: { method?: string; url?: string; body: string }[] = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      requests.push({ method: req.method, url: req.url, body });
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify(
          req.method === 'GET'
            ? {
                eligible: 1,
                candidates: [
                  { networkName: 'autopod-old', eligible: true },
                  { networkName: 'autopod-current', eligible: false, reason: 'current' },
                ],
              }
            : { released: 1, results: [{ networkName: 'autopod-old', outcome: 'removed' }] },
        ),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  vi.mocked(config.get).mockReturnValue(url as never);
  vi.mocked(getToken).mockResolvedValue('token');
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    const dryRun = new Command();
    registerDaemonCommands(dryRun);
    await dryRun.parseAsync(['node', 'ap', 'release-retained-networks']);
    expect(requests).toEqual([{ method: 'GET', url: '/maintenance/retained-networks', body: '' }]);
    expect(log.mock.calls.flat().join('\n')).toContain('1 of 2 retained bridges releasable');

    const apply = new Command();
    registerDaemonCommands(apply);
    await apply.parseAsync(['node', 'ap', 'release-retained-networks', '--apply', '--limit', '1']);
    expect(requests[1]).toEqual({
      method: 'POST',
      url: '/maintenance/retained-networks/release',
      body: JSON.stringify({ limit: 1 }),
    });
    expect(log.mock.calls.flat().join('\n')).toContain('Released');

    const both = new Command();
    both.exitOverride();
    registerDaemonCommands(both);
    await expect(
      both.parseAsync(['node', 'ap', 'release-retained-networks', '--apply', '--dry-run']),
    ).rejects.toThrow('Choose either --dry-run or --apply');
    expect(requests).toHaveLength(2);
  } finally {
    log.mockRestore();
    vi.mocked(config.get).mockReset();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
