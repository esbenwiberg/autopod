import { z } from 'zod';
import type { CodexAppServerClient } from './codex-app-server-client.js';
import { CodexRpcError } from './codex-app-server-client.js';

const delegationFeatures = ['multi_agent', 'multi_agent_v2'] as const;
export const singleAgentGoalCliArgs = delegationFeatures.flatMap((feature) => [
  '-c',
  `features.${feature}=false`,
]);

export async function assertSingleAgentGoalFeatures(
  client: Pick<CodexAppServerClient, 'request'>,
  threadId: string,
) {
  const parsed = z
    .object({
      data: z.array(z.object({ name: z.string(), enabled: z.boolean() })).max(512),
      nextCursor: z.null(),
    })
    .safeParse(await client.request('experimentalFeature/list', { threadId, limit: 512 }));
  if (
    !parsed.success ||
    delegationFeatures.some((name) => {
      const matching = parsed.data.data.filter((feature) => feature.name === name);
      return matching.length !== 1 || matching[0]?.enabled !== false;
    })
  )
    throw new CodexRpcError('SINGLE_AGENT_FEATURES_UNVERIFIED');
}
