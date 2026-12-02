import { Command } from 'commander';
import { afterEach, expect, it, vi } from 'vitest';
import type { AutopodClient } from '../api/client.js';
import { registerPodCommands } from './pod.js';

afterEach(() => vi.restoreAllMocks());
function fixture(executionTarget: 'local' | 'sandbox' = 'local') {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const receipt = {
    podId: 'exact-pod',
    requestKey: 'decision-1',
    intent: 'kill',
    state: 'cleanup_pending',
  };
  const client = {
    getSession: vi.fn(async () => ({ id: 'exact-pod', lifecycleGeneration: 1, executionTarget })),
    previewAzureSandboxKill: vi.fn(async () => ({
      intent: 'azure-sandbox-kill',
      podId: 'exact-pod',
      generation: 1,
      scope: 'exact-azure-group',
      sandboxIds: ['sandbox-uuid'],
      previewToken: 'preview-1',
    })),
    requestOperatorDisposal: vi.fn(async () => receipt),
    getOperatorDisposal: vi.fn(async () => ({ receipt })),
    observeOperatorDisposal: vi.fn(async () => receipt),
  };
  const program = new Command();
  program.exitOverride();
  registerPodCommands(program, () => client as unknown as AutopodClient);
  return { program, client, log };
}
it('uses exact Kill intent and retains a caller idempotency key without claiming killed', async () => {
  const f = fixture();
  await f.program.parseAsync(['kill', 'exact-pod', '--request-key', 'decision-1'], {
    from: 'user',
  });
  expect(f.client.requestOperatorDisposal).toHaveBeenCalledWith('exact-pod', {
    expectedGeneration: 1,
    intent: 'kill',
    requestKey: 'decision-1',
  });
  const output = f.log.mock.calls.flat().join(' ');
  expect(output).toContain('cleanup_pending');
  expect(output).not.toMatch(/pod.*killed\./i);
});
it('prints the exact Azure selection before accepting consent and sends only the new intent', async () => {
  const f = fixture('sandbox');
  await f.program.parseAsync(['kill', 'exact-pod'], { from: 'user' });
  expect(f.client.requestOperatorDisposal).not.toHaveBeenCalled();
  const output = f.log.mock.calls.flat().join(' ');
  expect(output).toContain('exact-azure-group');
  expect(output).toContain('sandbox-uuid');
  expect(output).toContain('sandbox-only files and reports');
  expect(output).toContain('--preview-token preview-1 --acknowledge-data-loss');

  const incomplete = fixture('sandbox');
  await expect(
    incomplete.program.parseAsync(['kill', 'exact-pod', '--acknowledge-data-loss'], {
      from: 'user',
    }),
  ).rejects.toThrow('requires both');
  expect(incomplete.client.requestOperatorDisposal).not.toHaveBeenCalled();

  const confirmed = fixture('sandbox');
  confirmed.client.requestOperatorDisposal.mockResolvedValue({
    podId: 'exact-pod',
    intent: 'azure-sandbox-kill',
    requestKey: 'decision-1',
    state: 'cleanup_pending',
    contract: 'azure-sandbox-kill-v1',
    scope: 'azure-sandboxes-only',
    generation: 1,
  } as Awaited<ReturnType<typeof confirmed.client.requestOperatorDisposal>>);
  await confirmed.program.parseAsync(
    [
      'kill',
      'exact-pod',
      '--preview-token',
      'preview-1',
      '--acknowledge-data-loss',
      '--request-key',
      'decision-1',
    ],
    { from: 'user' },
  );
  expect(confirmed.client.requestOperatorDisposal).toHaveBeenCalledExactlyOnceWith('exact-pod', {
    intent: 'azure-sandbox-kill',
    expectedGeneration: 1,
    requestKey: 'decision-1',
    acknowledgeDataLoss: true,
    previewToken: 'preview-1',
  });
});
it('fails closed against old Azure daemons during preview or confirmation', async () => {
  const old = fixture('sandbox');
  old.client.previewAzureSandboxKill.mockRejectedValue(new Error('Preview endpoint not found'));
  await expect(old.program.parseAsync(['kill', 'exact-pod'], { from: 'user' })).rejects.toThrow(
    'not found',
  );
  expect(old.client.requestOperatorDisposal).not.toHaveBeenCalled();
  const alias = fixture('sandbox');
  await alias.program.parseAsync(['pod', 'kill', 'exact-pod'], { from: 'user' });
  expect(alias.client.previewAzureSandboxKill).toHaveBeenCalledExactlyOnceWith('exact-pod');
  expect(alias.client.requestOperatorDisposal).not.toHaveBeenCalled();
  const mixed = fixture('sandbox');
  mixed.client.requestOperatorDisposal.mockRejectedValue(new Error('Unrecognized intent'));
  await expect(
    mixed.program.parseAsync(
      ['kill', 'exact-pod', '--preview-token', 'preview-1', '--acknowledge-data-loss'],
      { from: 'user' },
    ),
  ).rejects.toThrow('Unrecognized');
  expect(mixed.client.requestOperatorDisposal).toHaveBeenCalledOnce();
  expect(mixed.client.requestOperatorDisposal.mock.calls[0]).toEqual([
    'exact-pod',
    expect.objectContaining({ intent: 'azure-sandbox-kill' }),
  ]);
});
it('requires Delete loss acknowledgement and sends it only with Delete intent', async () => {
  const f = fixture();
  await expect(f.program.parseAsync(['delete', 'exact-pod'], { from: 'user' })).rejects.toThrow();
  expect(f.client.requestOperatorDisposal).not.toHaveBeenCalled();
  await f.program.parseAsync(
    ['delete', 'exact-pod', '--acknowledge-data-loss', '--request-key', 'decision-1'],
    { from: 'user' },
  );
  expect(f.client.requestOperatorDisposal).toHaveBeenCalledWith('exact-pod', {
    expectedGeneration: 1,
    intent: 'delete',
    requestKey: 'decision-1',
    acknowledgeDataLoss: true,
  });
});
it('reads receipt without mutation and refuses a prefix resolving to a different exact ID', async () => {
  const f = fixture();
  await f.program.parseAsync(['disposal', 'exact-pod'], { from: 'user' });
  expect(f.client.requestOperatorDisposal).not.toHaveBeenCalled();
  expect(f.client.observeOperatorDisposal).not.toHaveBeenCalled();
  await expect(f.program.parseAsync(['kill', 'exact'], { from: 'user' })).rejects.toThrow(
    /exact full/,
  );
});
