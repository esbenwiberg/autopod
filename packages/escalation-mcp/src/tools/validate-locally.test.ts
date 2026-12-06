import { describe, expect, it, vi } from 'vitest';
import type { ValidationPhaseName, ValidationPhaseResult } from '../pod-bridge.js';
import { validateLocally } from './validate-locally.js';

type PhaseStub = Partial<ValidationPhaseResult>;

function makeBridge(stubs: Partial<Record<ValidationPhaseName, PhaseStub>>) {
  const runValidationPhase = vi
    .fn<(podId: string, phase: ValidationPhaseName) => Promise<ValidationPhaseResult>>()
    .mockImplementation(async (_podId, phase) => {
      const stub = stubs[phase] ?? { configured: false };
      return {
        phase,
        configured: stub.configured ?? false,
        passed: stub.passed ?? false,
        exitCode: stub.exitCode ?? null,
        command: stub.command ?? null,
        durationMs: stub.durationMs ?? 0,
        output: stub.output ?? '',
        ...(stub.interruption ? { interruption: stub.interruption } : {}),
      };
    });
  return { runValidationPhase, readOperatorGuidance: vi.fn().mockReturnValue(null) };
}

describe('validateLocally', () => {
  it('returns zero-exit evidence, not a pass, when the build prints only restore progress', async () => {
    const bridge = makeBridge({
      build: {
        configured: true,
        passed: true,
        exitCode: 0,
        command: 'dotnet build -c Release --nologo',
        output: 'Determining projects to restore...',
      },
    });

    const result = JSON.parse(
      await validateLocally('pod-1', { phases: ['build'] }, bridge as never),
    );
    expect(result).toMatchObject({
      allCommandsExitedZero: true,
      evidence: 'command_exit_only',
    });
    expect(result).not.toHaveProperty('passed');
    const build = result.results.find((r: { phase: string }) => r.phase === 'build');
    expect(build).toMatchObject({ exitCode: 0, output: 'Determining projects to restore...' });
    expect(build).not.toHaveProperty('passed');
  });
  it('delivers operator messages between validation phases', async () => {
    const runValidationPhase = vi.fn(async (_podId: string, phase: ValidationPhaseName) => ({
      phase,
      configured: true,
      passed: true,
      exitCode: 0,
      command: phase,
      durationMs: 1,
      output: `${phase} passed`,
    }));
    const readOperatorGuidance = vi
      .fn()
      .mockReturnValueOnce(null)
      .mockReturnValueOnce({
        deliveryId: '00000000-0000-4000-8000-000000000001',
        messages: ['change course'],
      })
      .mockReturnValue(null);
    const raw = await validateLocally('pod-1', { phases: ['lint', 'build'] }, {
      runValidationPhase,
      readOperatorGuidance,
    } as never);

    expect(JSON.parse(raw)).toMatchObject({
      allCommandsExitedZero: false,
      results: [{ phase: 'setup' }],
      operatorInterruption: {
        interruptedTool: 'validate_locally',
        operatorMessages: ['change course'],
      },
    });
    expect(runValidationPhase).toHaveBeenCalledTimes(1);
    expect(runValidationPhase).not.toHaveBeenCalledWith('pod-1', 'lint');
  });
  it('reports all commands exited zero when every configured phase runs normally', async () => {
    const bridge = makeBridge({
      setup: { configured: true, passed: true, exitCode: 0, command: 'npm install' },
      lint: { configured: true, passed: true, exitCode: 0, command: 'biome check .' },
      build: { configured: true, passed: true, exitCode: 0, command: 'npm run build' },
      tests: { configured: true, passed: true, exitCode: 0, command: 'npm test' },
    });

    const raw = await validateLocally('pod-1', {}, bridge as never);
    const result = JSON.parse(raw);

    expect(result.allCommandsExitedZero).toBe(true);
    expect(result.results).toHaveLength(4);
    expect(result.results.map((r: { phase: string }) => r.phase)).toEqual([
      'setup',
      'lint',
      'build',
      'tests',
    ]);
    expect(bridge.runValidationPhase).toHaveBeenCalledTimes(4);
  });

  it('surfaces the nonzero exit and output of a failed phase', async () => {
    const bridge = makeBridge({
      lint: { configured: true, passed: true, exitCode: 0, command: 'biome check .' },
      build: { configured: true, passed: true, exitCode: 0, command: 'npm run build' },
      tests: {
        configured: true,
        passed: false,
        exitCode: 1,
        command: 'npm test',
        output: 'AssertionError: expected 1 to equal 2',
      },
    });

    const raw = await validateLocally('pod-1', {}, bridge as never);
    const result = JSON.parse(raw);

    expect(result.allCommandsExitedZero).toBe(false);
    const failing = result.results.find((r: { phase: string }) => r.phase === 'tests');
    expect(failing.exitCode).toBe(1);
    expect(failing.output).toContain('AssertionError');
  });

  it('skips tests when build fails (matches the daemon pipeline)', async () => {
    const bridge = makeBridge({
      lint: { configured: true, passed: true, exitCode: 0, command: 'biome check .' },
      build: {
        configured: true,
        passed: false,
        exitCode: 1,
        command: 'npm run build',
        output: 'TS2304: Cannot find name foo',
      },
      tests: { configured: true, passed: true, exitCode: 0, command: 'npm test' },
    });

    const raw = await validateLocally('pod-1', {}, bridge as never);
    const result = JSON.parse(raw);

    expect(result.allCommandsExitedZero).toBe(false);
    const tests = result.results.find((r: { phase: string }) => r.phase === 'tests');
    expect(tests.skipped).toBe(true);
    expect(tests.skippedReason).toContain('Build failed');
    // Tests phase should not have actually been executed
    const calledPhases = bridge.runValidationPhase.mock.calls.map((c) => c[1]);
    expect(calledPhases).not.toContain('tests');
  });

  it('exposes an interrupted build and does not start tests', async () => {
    const bridge = makeBridge({
      build: { configured: true, interruption: 'cancelled', output: 'Partial output' },
      tests: { configured: true, passed: true, exitCode: 0 },
    });
    const result = JSON.parse(
      await validateLocally('pod-1', { phases: ['build', 'tests'] }, bridge as never),
    );
    expect(result.allCommandsExitedZero).toBe(false);
    expect(result.results[1]).toMatchObject({
      phase: 'build',
      exitCode: null,
      interruption: 'cancelled',
      output: 'Partial output',
    });
    expect(result.results[2]).toMatchObject({ phase: 'tests', skipped: true });
    expect(bridge.runValidationPhase).not.toHaveBeenCalledWith('pod-1', 'tests');
  });

  it('prepends setup to an explicit downstream phase request', async () => {
    const bridge = makeBridge({
      setup: { configured: true, passed: true, exitCode: 0, command: 'pip install -e ".[dev]"' },
      lint: { configured: true, passed: true, exitCode: 0, command: 'ruff check .' },
    });

    const raw = await validateLocally('pod-1', { phases: ['lint'] }, bridge as never);
    const result = JSON.parse(raw);

    expect(result.allCommandsExitedZero).toBe(true);
    expect(result.results.map((r: { phase: string }) => r.phase)).toEqual(['setup', 'lint']);
    expect(bridge.runValidationPhase.mock.calls.map((c) => c[1])).toEqual(['setup', 'lint']);
  });

  it('runs setup again on every validate_locally call', async () => {
    const bridge = makeBridge({
      setup: { configured: true, passed: true, exitCode: 0, command: 'npm install' },
      lint: { configured: true, passed: true, exitCode: 0, command: 'biome check .' },
    });

    await validateLocally('pod-1', { phases: ['lint'] }, bridge as never);
    await validateLocally('pod-1', { phases: ['lint'] }, bridge as never);

    expect(bridge.runValidationPhase.mock.calls.map((c) => c[1])).toEqual([
      'setup',
      'lint',
      'setup',
      'lint',
    ]);
  });

  it('skips requested downstream phases when setup fails', async () => {
    const bridge = makeBridge({
      setup: {
        configured: true,
        passed: false,
        exitCode: 1,
        command: 'pip install -e ".[dev]"',
        output: 'could not install tools',
      },
      lint: { configured: true, passed: true, exitCode: 0, command: 'ruff check .' },
      build: { configured: true, passed: true, exitCode: 0, command: 'npm run build' },
    });

    const raw = await validateLocally('pod-1', { phases: ['lint', 'build'] }, bridge as never);
    const result = JSON.parse(raw);

    expect(result.allCommandsExitedZero).toBe(false);
    expect(result.results.map((r: { phase: string }) => r.phase)).toEqual([
      'setup',
      'lint',
      'build',
    ]);
    expect(result.results[1].skipped).toBe(true);
    expect(result.results[1].skippedReason).toContain('Setup failed');
    expect(result.results[2].skipped).toBe(true);
    expect(bridge.runValidationPhase.mock.calls.map((c) => c[1])).toEqual(['setup']);
  });

  it('does not count unconfigured phases as failed commands', async () => {
    const bridge = makeBridge({
      lint: { configured: false },
      build: { configured: true, passed: true, exitCode: 0, command: 'npm run build' },
      tests: { configured: false },
    });

    const raw = await validateLocally('pod-1', {}, bridge as never);
    const result = JSON.parse(raw);

    expect(result.allCommandsExitedZero).toBe(true);
  });

  it('does not report zero exits when nothing ran', async () => {
    const bridge = makeBridge({
      lint: { configured: false },
      build: { configured: false },
      tests: { configured: false },
    });

    const raw = await validateLocally('pod-1', {}, bridge as never);
    const result = JSON.parse(raw);

    expect(result.allCommandsExitedZero).toBe(false);
  });

  it('honours an explicit phases list and runs only those', async () => {
    const bridge = makeBridge({
      lint: { configured: true, passed: true, exitCode: 0, command: 'biome check .' },
      build: { configured: true, passed: true, exitCode: 0, command: 'npm run build' },
      tests: { configured: true, passed: true, exitCode: 0, command: 'npm test' },
    });

    const raw = await validateLocally('pod-1', { phases: ['lint'] }, bridge as never);
    const result = JSON.parse(raw);

    expect(result.results).toHaveLength(2);
    expect(result.results.map((r: { phase: string }) => r.phase)).toEqual(['setup', 'lint']);
    expect(bridge.runValidationPhase).toHaveBeenCalledTimes(2);
  });

  it('runs phases in canonical order regardless of caller order', async () => {
    const bridge = makeBridge({
      setup: { configured: true, passed: true, exitCode: 0, command: 'npm install' },
      lint: { configured: true, passed: true, exitCode: 0, command: 'biome check .' },
      build: { configured: true, passed: true, exitCode: 0, command: 'npm run build' },
      tests: { configured: true, passed: true, exitCode: 0, command: 'npm test' },
    });

    await validateLocally('pod-1', { phases: ['tests', 'lint', 'build'] }, bridge as never);

    const calledPhases = bridge.runValidationPhase.mock.calls.map((c) => c[1]);
    expect(calledPhases).toEqual(['setup', 'lint', 'build', 'tests']);
  });

  it('runs setup first when the caller includes setup out of order', async () => {
    const bridge = makeBridge({
      setup: { configured: true, passed: true, exitCode: 0, command: 'npm install' },
      lint: { configured: true, passed: true, exitCode: 0, command: 'biome check .' },
    });

    await validateLocally('pod-1', { phases: ['lint', 'setup'] }, bridge as never);

    const calledPhases = bridge.runValidationPhase.mock.calls.map((c) => c[1]);
    expect(calledPhases).toEqual(['setup', 'lint']);
  });

  it('rejects unknown phases with a clear error', async () => {
    const bridge = makeBridge({});

    await expect(
      validateLocally('pod-1', { phases: ['typecheck' as ValidationPhaseName] }, bridge as never),
    ).rejects.toThrow(/Unknown phase/);
  });
});
