import { describe, expect, it } from 'vitest';
import { nativeGoalCapability } from './native-goal-capability.js';

const identity = {
  runtime: 'codex' as const,
  runtimeVersion: '0.152.1',
  imageDigest: `sha256:${'a'.repeat(64)}`,
  backend: 'local' as const,
  providerId: 'openai',
  accountId: 'account',
};
const evidence = {
  ...identity,
  observedAt: '2026-09-13T20:00:00Z',
  evidenceId: 'fixture-record',
  checks: {
    start: true,
    continuation: true,
    terminalEvidence: true,
    cancellation: true,
    resume: true,
    daemonRecovery: true,
    usageIncludingEvaluator: true,
    confirmedTermination: true,
  },
};
describe('native Goal capability evidence', () => {
  it('cannot enable an unimplemented adapter merely by supplying a receipt', () => {
    const claude = { ...identity, runtime: 'claude' as const };
    expect(nativeGoalCapability(claude, [{ ...evidence, ...claude }])).toMatchObject({
      available: false,
      reason: expect.stringContaining('not implemented'),
    });
    const sandbox = { ...identity, backend: 'sandbox' as const };
    expect(nativeGoalCapability(sandbox, [{ ...evidence, ...sandbox }])).toMatchObject({
      available: true,
      evidenceId: 'fixture-record',
    });
  });
  it('admits a run-only receipt solely for the exact model and environment when requested', () => {
    const imageKey = 'b'.repeat(64);
    const binding = {
      ...identity,
      backend: 'sandbox' as const,
      model: 'gpt-6.2-sol',
      environmentImageKey: imageKey,
    };
    const {
      resume: _resume,
      daemonRecovery: _daemonRecovery,
      usageIncludingEvaluator: _evaluator,
      ...uninterrupted
    } = evidence.checks;
    const checks = { ...uninterrupted, rootThreadUsage: true, delegationDisabled: true };
    const receipt = { ...evidence, ...binding, scope: 'run-only', checks };
    expect(nativeGoalCapability(binding, [receipt])).toMatchObject({ available: false });
    expect(nativeGoalCapability(binding, [receipt], false, 'run-only')).toMatchObject({
      available: true,
    });
    expect(
      nativeGoalCapability({ ...binding, model: 'other' }, [receipt], false, 'run-only'),
    ).toMatchObject({ available: false });
    expect(
      nativeGoalCapability(
        { ...binding, environmentImageKey: 'c'.repeat(64) },
        [receipt],
        false,
        'run-only',
      ),
    ).toMatchObject({ available: false });
    expect(
      nativeGoalCapability(
        binding,
        [{ ...receipt, checks: { ...checks, delegationDisabled: false } }],
        false,
        'run-only',
      ),
    ).toMatchObject({ available: false });
  });
  it('requires all provider checks for the exact image/runtime/backend/provider', () => {
    expect(nativeGoalCapability(identity, [])).toMatchObject({ available: false });
    expect(nativeGoalCapability(identity, [evidence])).toEqual({
      available: true,
      evidenceId: 'fixture-record',
    });
    expect(
      nativeGoalCapability(identity, [
        { ...evidence, checks: { ...evidence.checks, usageIncludingEvaluator: false } },
      ]),
    ).toMatchObject({ available: false });
    expect(
      nativeGoalCapability({ ...identity, runtimeVersion: '0.153.0' }, [evidence]),
    ).toMatchObject({ available: false });
    expect(nativeGoalCapability({ ...identity, backend: 'sandbox' }, [evidence])).toMatchObject({
      available: false,
    });
    expect(
      nativeGoalCapability({ ...identity, providerId: 'different' }, [evidence]),
    ).toMatchObject({ available: false });
    expect(nativeGoalCapability(identity, [evidence], true)).toMatchObject({ available: false });
    expect(nativeGoalCapability({ ...identity, accountId: 'different' }, [evidence])).toMatchObject(
      { available: false },
    );
  });
});
