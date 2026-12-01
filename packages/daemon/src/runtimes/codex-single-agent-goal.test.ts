import { expect, it, vi } from 'vitest';
import {
  assertSingleAgentGoalFeatures,
  singleAgentGoalCliArgs,
} from './codex-single-agent-goal.js';

it('pins both Codex delegation switches and verifies them against the loaded thread', async () => {
  expect(singleAgentGoalCliArgs).toEqual([
    '-c',
    'features.multi_agent=false',
    '-c',
    'features.multi_agent_v2=false',
  ]);
  const request = vi.fn().mockResolvedValue({
    data: [
      { name: 'multi_agent', enabled: false },
      { name: 'multi_agent_v2', enabled: false },
    ],
    nextCursor: null,
  });
  await expect(assertSingleAgentGoalFeatures({ request }, 'thread')).resolves.toBeUndefined();
  expect(request).toHaveBeenCalledWith('experimentalFeature/list', {
    threadId: 'thread',
    limit: 512,
  });
});

it.each([
  { data: [{ name: 'multi_agent', enabled: false }], nextCursor: null },
  {
    data: [
      { name: 'multi_agent', enabled: false },
      { name: 'multi_agent_v2', enabled: true },
    ],
    nextCursor: null,
  },
  {
    data: [
      { name: 'multi_agent', enabled: false },
      { name: 'multi_agent_v2', enabled: false },
    ],
    nextCursor: 'partial',
  },
])('fails closed on missing, enabled, or partial feature evidence', async (value) => {
  const request = vi.fn().mockResolvedValue(value);
  await expect(assertSingleAgentGoalFeatures({ request }, 'thread')).rejects.toThrow(
    'SINGLE_AGENT_FEATURES_UNVERIFIED',
  );
});
