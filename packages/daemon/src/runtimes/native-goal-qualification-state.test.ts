import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { NativeGoalObservation } from '@autopod/shared';
import pino from 'pino';
import { expect, it, vi } from 'vitest';
import { sandboxGoalProcess } from '../containers/sandbox-goal-process.js';
import type { ContainerManager } from '../interfaces/container-manager.js';
import { qualificationObjective } from './native-goal-qualification.js';
import { openGoalQualificationState } from './native-goal-qualification-state.js';

it('retains the saved attempt when the backend cannot confirm the old process exited', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'autopod-goal-qualification-state-'));
  try {
    const containerId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const config = {
      dbPath: join(dir, 'scratch.db'),
      migrations: join(__dirname, '../db/migrations'),
      logger: pino({ level: 'silent' }),
      model: 'gpt-6.2-sol',
      podId: 'qualification-fixture',
      accountId: 'account-fixture',
      image: `example.azurecr.io/autopod/environment@sha256:${'a'.repeat(64)}`,
      manager: {
        terminateRecordedExec: vi
          .fn()
          .mockRejectedValue(new Error('Sandbox Goal termination is unconfirmed')),
      } as unknown as ContainerManager,
      onRecoveryFailure: vi.fn(),
      containerId,
    };
    const first = openGoalQualificationState({ ...config, stage: 'first' });
    const before: NativeGoalObservation = {
      state: 'active',
      objective: qualificationObjective,
      nativeStatus: 'active',
      nativeSessionId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      sequence: 10,
      cumulativeTokens: 25_200,
      cumulativeSeconds: 30,
    };
    first.checkpoint(
      before,
      sandboxGoalProcess(containerId, 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'),
    );
    first.close();
    expect(() => openGoalQualificationState({ ...config, stage: 'first' })).toThrow('EEXIST');
    const second = openGoalQualificationState({ ...config, stage: 'resume' });
    try {
      await expect(second.recover()).rejects.toThrow('QUALIFICATION_DURABLE_RECOVERY_NOT_PROVEN');
      expect(config.manager.terminateRecordedExec).toHaveBeenCalledOnce();
      expect(config.onRecoveryFailure).toHaveBeenCalledExactlyOnceWith(
        'SANDBOX_SUPERVISOR_EXIT_UNCONFIRMED',
      );
    } finally {
      second.close();
    }
    expect(() =>
      openGoalQualificationState({ ...config, stage: 'resume', accountId: 'other' }),
    ).toThrow('QUALIFICATION_SCRATCH_CUSTODY_MISMATCH');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
