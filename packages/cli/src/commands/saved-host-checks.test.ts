import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AutopodClient } from '../api/client.js';
import { registerSavedHostChecksCommand } from './saved-host-checks.js';

const client = {
  inspectSavedHostChecks: vi.fn(),
  selectSavedHostChecks: vi.fn(),
  observeSavedHostChecks: vi.fn(),
};
const getClient = vi.fn(() => client as unknown as AutopodClient);
const binding = 'ab'.repeat(32);
const reason = 'Select committed bytes, not original Sandbox state';
const exact = [
  '--sequence',
  '3',
  '--request-id',
  'req-1',
  '--binding',
  binding,
  '--reason',
  reason,
];

function run(...args: string[]) {
  const program = new Command().exitOverride();
  registerSavedHostChecksCommand(program, getClient);
  return program.parseAsync(['saved-host-checks', 'pod-id', ...args], { from: 'user' });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe('saved-host-checks', () => {
  it('only reads for inspection and exact observation', async () => {
    await run('--sequence', '3');
    await run('--observe', 'req-1');
    expect(client.inspectSavedHostChecks).toHaveBeenCalledExactlyOnceWith('pod-id', 3);
    expect(client.observeSavedHostChecks).toHaveBeenCalledExactlyOnceWith('pod-id', 'req-1');
    expect(client.selectSavedHostChecks).not.toHaveBeenCalled();
  });

  it('requires explicit selection and acknowledgement before contacting the daemon', async () => {
    await expect(run(...exact)).rejects.toThrow('explicit --select');
    await expect(run('--select', ...exact)).rejects.toThrow('--accept-unknown-sandbox-changes');
    await expect(run('--observe', 'req-1', ...exact)).rejects.toThrow('by itself');
    expect(getClient).not.toHaveBeenCalled();
  });

  it('submits the publicly inspected identity, consent and immutable key', async () => {
    await run('--select', ...exact, '--accept-unknown-sandbox-changes');
    expect(client.selectSavedHostChecks).toHaveBeenCalledExactlyOnceWith('pod-id', {
      id: 'req-1',
      sequence: 3,
      expectedBinding: binding,
      acceptUnknownSandboxChanges: true,
      reason,
    });
    expect(client.inspectSavedHostChecks).not.toHaveBeenCalled();
  });
});
