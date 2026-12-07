import type { ScanFinding } from '@autopod/shared';
import { describe, expect, it, vi } from 'vitest';
import { CodexSandboxStartRefusal } from '../containers/codex-sandbox-start-refusal.js';
import { hostNetworkCapacityError } from '../containers/docker-network-manager.js';
import { ExecInterruptedError, ExecNotDispatchedError } from '../containers/exec-exit-evidence.js';
import { SandboxInfrastructureError } from '../containers/sandbox-api-client.js';
import {
  createCompletionDiagnostics,
  describeSyncFailure,
  formatElapsedDuration,
  operatorErrorMessage,
  sanitizeFailureReason,
  sanitizeSecurityScanLogValue,
  summarizeAgentCompletionBlocker,
} from './completion-diagnostics.js';

describe('completion operator diagnostics', () => {
  it.each(['setup', 'agent', 'completion'] as const)('preserves the %s failure prefix', (phase) => {
    expect(operatorErrorMessage(new Error('Synthetic failure'), phase)).toContain(
      'Synthetic failure',
    );
    expect(operatorErrorMessage(new Error('Synthetic failure'), phase)).toContain(
      phase === 'setup'
        ? 'before the agent'
        : phase === 'agent'
          ? 'while the agent'
          : 'while finalizing',
    );
  });
  it('reports setup exec timeouts without suggesting validation Resume', () => {
    const err = new ExecInterruptedError({
      cause: 'timeout',
      timeoutMs: 5_000,
      cleanup: 'unverified',
    });
    const message = operatorErrorMessage(err, 'setup');

    expect(message).toContain('timed out after 5000ms');
    expect(message).toContain('Command exit is unverified');
    expect(message).toContain('cleanup unverified');
    expect(message).not.toMatch(/validation Resume|test failures/);
    expect(operatorErrorMessage(err, 'validation')).toContain('validation Resume');

    const observed = new ExecInterruptedError(
      { cause: 'timeout', timeoutMs: 5_000, cleanup: 'confirmed', observedExitCode: 1 },
      'exit evidence received during cleanup',
    );
    expect(operatorErrorMessage(observed, 'setup')).toContain(
      'exit evidence received during cleanup; cleanup confirmed. Command exit observed with code 1.',
    );
  });

  it('does not report a non-dispatched agent command as running', () => {
    const message = operatorErrorMessage(
      new ExecNotDispatchedError('before-start', new Error('WebSocket failed')),
      'agent',
    );
    expect(message).toMatch(/^Could not start the agent command:.*WebSocket failed/);
  });
  it('uses a fixed pre-start fallback when the config operation is unavailable', () => {
    const cause = new SandboxInfrastructureError(403, {});
    expect(
      operatorErrorMessage(new CodexSandboxStartRefusal('runtime-config', cause), 'agent'),
    ).toBe('Could not start this Codex invocation: runtime configuration failed (HTTP 403).');
  });
  it('reports host network capacity with its own code instead of a generic setup failure', () => {
    const message = operatorErrorMessage(
      hostNetworkCapacityError({
        totalPodNetworks: 30,
        candidates: 30,
        removed: 0,
        retained: 26,
        attached: 4,
        failed: 0,
      }),
      'setup',
    );
    expect(message).toMatch(/^Pod could not start \(HOST_NETWORK_CAPACITY\): Host network/);
    expect(message).not.toContain('Pod setup failed');
    expect(message).toContain('26 are held by retained checkpoints');
    expect(message).toContain('default-address-pools');
  });
  it.each([
    'bwrap: no permissions to create a new namespace',
    'blocked by the execution environment',
    "can't inspect files or edit code",
  ])('recognizes original environment blocker %s', (result) => {
    expect(summarizeAgentCompletionBlocker(result)).toEqual(expect.any(String));
  });
  it('retains bounds, normalization, fallback and original sync error identity rendering', () => {
    expect(sanitizeSecurityScanLogValue(' a\n b ', 'fallback')).toBe('a b');
    expect(sanitizeSecurityScanLogValue(' ', 'fallback')).toBe('fallback');
    expect(sanitizeSecurityScanLogValue('x'.repeat(450), 'fallback')).toHaveLength(400);
    expect(sanitizeFailureReason('x'.repeat(1400), 'Failure')).toHaveLength(1209);
    expect(describeSyncFailure(new TypeError('synthetic'))).toBe('TypeError: synthetic');
    expect(describeSyncFailure(7)).toBe('7');
    expect(formatElapsedDuration(1234)).toBe('1.2s');
    expect(summarizeAgentCompletionBlocker('Ordinary completion')).toBeNull();
  });
  it('emits only twenty bounded finding rows plus summary and omission count with fatal=false', () => {
    const emit = vi.fn();
    const owner = createCompletionDiagnostics({ emitActivityError: emit });
    const findings: ScanFinding[] = Array.from({ length: 22 }, (_, i) => ({
      severity: 'high',
      detector: 'secrets',
      snippet: '[redacted synthetic finding]',
      ruleId: `rule-${i}`,
      file: `file-${i}`,
      line: i + 1,
    }));
    owner.emitBlockingSecurityScanFindings('pod', findings);
    expect(emit).toHaveBeenCalledTimes(22);
    expect(emit.mock.calls.every((call) => call[0] === 'pod' && call[2] === false)).toBe(true);
    expect(emit.mock.calls.at(-1)?.[1]).toContain('2 additional security findings');
  });
});
