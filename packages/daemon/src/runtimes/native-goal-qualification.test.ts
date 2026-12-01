import { expect, it, vi } from 'vitest';
import type { ContainerManager } from '../interfaces/container-manager.js';
import { qualifyNativeGoal } from './native-goal-qualification.js';

const digest = `sha256:${'a'.repeat(64)}`;
function fixture() {
  const exec = vi.fn<ContainerManager['execInContainer']>();
  const stream = vi.fn<ContainerManager['execStreaming']>();
  const manager = {
    supportsExecRecovery: true,
    terminateRecordedExec: vi.fn(),
    getExecutionMetadata: vi.fn().mockResolvedValue({ imageDigest: digest }),
    execInContainer: exec,
    execStreaming: stream,
  } as unknown as ContainerManager;
  return {
    manager,
    exec,
    stream,
    input: {
      manager,
      freshManager: () => manager,
      containerId: 'fixture',
      image: `example.azurecr.io/autopod/environment@${digest}`,
      runtimeVersion: '0.171.0',
      model: 'gpt-6.2-sol',
      auth: {
        type: 'chatgptAuthTokens' as const,
        accessToken: 'fixture',
        chatgptAccountId: 'fixture',
      },
      deadline: Date.now() + 2000,
      recordProcess: vi.fn(),
      recordProgress: vi.fn(),
    },
  };
}
const ok = (stdout = '') => ({ stdout, stderr: '', exitCode: 0 });

it('checks observed image identity before executing anything', async () => {
  const { input, manager, exec, stream } = fixture();
  vi.mocked(manager.getExecutionMetadata)?.mockResolvedValue({
    imageDigest: null,
    memoryLimitBytes: null,
    cpuLimit: null,
    networkMode: null,
  });
  await expect(qualifyNativeGoal(input)).rejects.toThrow('QUALIFICATION_IMAGE_MISMATCH');
  expect(exec).not.toHaveBeenCalled();
  expect(stream).not.toHaveBeenCalled();
});

it('refuses to open the app server unless it can prepare a fresh scratch workspace and home', async () => {
  const { input, exec, stream } = fixture();
  exec
    .mockResolvedValueOnce(ok('/usr/local/bin/codex\n'))
    .mockResolvedValueOnce(ok('codex-cli 0.171.0\n'))
    .mockResolvedValueOnce(ok())
    .mockResolvedValueOnce({ stdout: '', stderr: 'not logged', exitCode: 1 });
  await expect(qualifyNativeGoal(input)).rejects.toThrow('QUALIFICATION_HOME_UNAVAILABLE');
  expect(exec.mock.calls[2]?.[1]).toEqual([
    'mkdir',
    '-m',
    '0700',
    '--',
    '/tmp/autopod-goal-qualification-workspace',
  ]);
  expect(exec.mock.calls[3]?.[1]).toEqual(expect.arrayContaining(['/home/autopod/.codex']));
  expect(stream).not.toHaveBeenCalled();
});
