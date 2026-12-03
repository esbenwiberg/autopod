import type { OperatorDisposalReceipt } from '@autopod/shared';
import { Command } from 'commander';
import { afterEach, expect, it, vi } from 'vitest';
import type { AutopodClient } from '../api/client.js';
import { registerPodCommands } from './pod.js';

afterEach(() => vi.restoreAllMocks());
function fixture(executionTarget: 'local' | 'sandbox' = 'local') {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const receipt: OperatorDisposalReceipt = {
    contract: 'operator-disposal-v1',
    podId: 'exact-pod',
    generation: 1,
    requestKey: 'decision-1',
    intent: 'kill',
    actor: { type: 'human', userId: 'fixture' },
    acceptedAt: '2026-01-01T00:00:00Z',
    scope: 'exact-pod-unpublished-resources',
    state: 'cleanup_pending',
    diagnostics: [],
  };
  const client = {
    getSession: vi.fn(
      async (
        _id: string,
      ): Promise<{
        id: string;
        lifecycleGeneration: number;
        executionTarget: string;
        containerId?: string;
      }> => ({
        id: 'exact-pod',
        lifecycleGeneration: 1,
        executionTarget,
      }),
    ),
    previewAzureSandboxKill: vi.fn(async () => ({
      intent: 'azure-sandbox-kill',
      podId: 'exact-pod',
      generation: 1,
      scope: 'exact-azure-group',
      sandboxIds: ['sandbox-uuid'],
      previewToken: 'preview-1',
    })),
    requestOperatorDisposal: vi.fn<AutopodClient['requestOperatorDisposal']>(async () => receipt),
    getOperatorDisposal: vi.fn<AutopodClient['getOperatorDisposal']>(async () => ({ receipt })),
    observeOperatorDisposal: vi.fn(async () => receipt),
    observeOperatorExecutionClosure: vi.fn<AutopodClient['observeOperatorExecutionClosure']>(
      async () => receipt,
    ),
  };
  const program = new Command();
  program.exitOverride();
  registerPodCommands(program, () => client as unknown as AutopodClient);
  return { program, client, log, receipt };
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
  expect(f.client.observeOperatorExecutionClosure).not.toHaveBeenCalled();
  await expect(f.program.parseAsync(['kill', 'exact'], { from: 'user' })).rejects.toThrow(
    /exact full/,
  );
});

it('previews exact Abandon targets read-only, including a refused prefix', async () => {
  const f = fixture('sandbox');
  f.client.getOperatorDisposal.mockResolvedValueOnce({ receipt: null });
  await f.program.parseAsync(['abandon', 'exact-pod', 'exact'], { from: 'user' });
  expect(f.client.previewAzureSandboxKill).toHaveBeenCalledExactlyOnceWith('exact-pod');
  expect(f.client.requestOperatorDisposal).not.toHaveBeenCalled();
  expect(f.client.observeOperatorDisposal).not.toHaveBeenCalled();
  expect(JSON.parse(f.log.mock.calls[0]![0])).toMatchObject({
    selectionDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
    results: [
      { id: 'exact-pod', outcome: 'preview', action: 'azure-sandbox-kill' },
      { id: 'exact', outcome: 'refused' },
    ],
  });
});

it('observes an existing fence once and reports a partial outcome', async () => {
  const f = fixture('sandbox');
  f.client.getSession.mockImplementation(async (id) => ({
    id,
    lifecycleGeneration: 1,
    executionTarget: id.startsWith('docker-') ? 'local' : 'sandbox',
  }));
  f.client.getOperatorDisposal.mockImplementation(async (id) => ({
    receipt:
      id === 'docker-pod'
        ? null
        : {
            ...f.receipt,
            podId: id,
            generation: id === 'stale-pod' ? 0 : 1,
          },
  }));
  f.client.requestOperatorDisposal.mockImplementation(async (id, request) => ({
    ...f.receipt,
    podId: id,
    requestKey: request.requestKey,
  }));
  f.client.observeOperatorExecutionClosure.mockResolvedValueOnce({
    ...f.receipt,
    executionClosure: {
      proof: 'azure-sandboxes-absent',
      scope: 'exact-azure-group',
      sandboxIds: ['sandbox-uuid'],
      observedBy: f.receipt.actor,
      observedAt: f.receipt.acceptedAt,
    },
  });
  f.client.observeOperatorExecutionClosure.mockResolvedValueOnce({
    ...f.receipt,
    podId: 'docker-fenced',
    dockerExecutionClosure: {
      proof: 'docker-containers-stopped',
      engineId: 'fixture-engine',
      containerIds: ['a'.repeat(64)],
      observedBy: f.receipt.actor,
      observedAt: f.receipt.acceptedAt,
    },
  });
  const args = ['abandon', 'exact-pod', 'docker-fenced', 'docker-pod', 'stale-pod'];
  await f.program.parseAsync(args, { from: 'user' });
  const { selectionDigest } = JSON.parse(f.log.mock.calls[0]![0]);
  const priorExitCode = process.exitCode;
  try {
    await f.program.parseAsync([...args, '--apply', '--expected-selection', selectionDigest], {
      from: 'user',
    });
    expect(process.exitCode).toBe(1);
  } finally {
    process.exitCode = priorExitCode;
  }
  expect(f.client.requestOperatorDisposal).toHaveBeenCalledExactlyOnceWith(
    'docker-pod',
    expect.objectContaining({ expectedGeneration: 1, expectedContainerId: null, intent: 'kill' }),
  );
  expect(f.client.observeOperatorDisposal).not.toHaveBeenCalled();
  expect(f.client.observeOperatorExecutionClosure).toHaveBeenNthCalledWith(
    1,
    'exact-pod',
    'decision-1',
  );
  expect(f.client.observeOperatorExecutionClosure).toHaveBeenNthCalledWith(
    2,
    'docker-fenced',
    'decision-1',
  );
  expect(JSON.parse(f.log.mock.calls[1]![0])).toMatchObject({
    selectionDigest,
    results: [
      { id: 'exact-pod', outcome: 'verified', receipt: { state: 'cleanup_pending' } },
      { id: 'docker-fenced', outcome: 'verified', receipt: { state: 'cleanup_pending' } },
      { id: 'docker-pod', outcome: 'pending', action: 'kill' },
      { id: 'stale-pod', outcome: 'refused' },
    ],
  });
});

it.each([
  { lifecycleGeneration: 2, containerId: 'a'.repeat(64) },
  { lifecycleGeneration: 1, containerId: 'b'.repeat(64) },
])('refuses the whole Abandon batch when a later target changes: %j', async (replacement) => {
  const f = fixture();
  let changed = false;
  f.client.getSession.mockImplementation(async (id) => ({
    id,
    executionTarget: 'local',
    ...(changed && id === 'second-pod'
      ? replacement
      : { lifecycleGeneration: 1, containerId: 'a'.repeat(64) }),
  }));
  f.client.getOperatorDisposal.mockResolvedValue({ receipt: null });
  const args = ['abandon', 'first-pod', 'second-pod'];
  await f.program.parseAsync(args, { from: 'user' });
  const { selectionDigest } = JSON.parse(f.log.mock.calls[0]![0]);
  changed = true;
  await expect(
    f.program.parseAsync([...args, '--apply', '--expected-selection', selectionDigest], {
      from: 'user',
    }),
  ).rejects.toThrow('No actions applied');
  expect(f.client.requestOperatorDisposal).not.toHaveBeenCalled();
  expect(f.client.observeOperatorExecutionClosure).not.toHaveBeenCalled();
});

it('requires a preview digest for non-Azure Abandon apply', async () => {
  const f = fixture();
  await expect(
    f.program.parseAsync(['abandon', 'exact-pod', '--apply'], { from: 'user' }),
  ).rejects.toThrow('--expected-selection');
  expect(f.client.getSession).not.toHaveBeenCalled();
  expect(f.client.requestOperatorDisposal).not.toHaveBeenCalled();
});

it('requires separate exact Azure consent before Abandon can dispatch destruction', async () => {
  const f = fixture('sandbox');
  await expect(
    f.program.parseAsync(
      [
        'abandon',
        'exact-pod',
        'other-pod',
        '--apply',
        '--preview-token',
        'token',
        '--acknowledge-data-loss',
      ],
      { from: 'user' },
    ),
  ).rejects.toThrow('one ID');
  expect(f.client.requestOperatorDisposal).not.toHaveBeenCalled();
});
