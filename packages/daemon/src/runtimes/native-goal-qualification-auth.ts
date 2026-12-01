import { Buffer } from 'node:buffer';
import type { ProviderAccount } from '@autopod/shared';
import { z } from 'zod';
import type { CodexAppServerClient } from './codex-app-server-client.js';

const storedAuth = z.object({
  tokens: z.object({
    access_token: z
      .string()
      .regex(/^[\w-]+\.[\w-]+\.[\w-]+$/)
      .max(16_384),
    account_id: z.string().regex(/^[\w-]{1,200}$/),
  }),
});
const claims = z.object({ exp: z.number().int().positive() });

/** No refresh token leaves the host; qualification never rotates or updates the stored account. */
export function readGoalQualificationAuth(
  account: ProviderAccount,
  deadlineMs: number,
  now = Date.now(),
) {
  const credentials = account.credentials;
  if (
    account.provider !== 'openai' ||
    credentials?.provider !== 'openai' ||
    credentials.authMode !== 'chatgpt' ||
    !credentials.authJson ||
    !Number.isFinite(deadlineMs) ||
    deadlineMs <= now
  )
    throw new Error('QUALIFICATION_STORED_CHATGPT_AUTH_REQUIRED');
  try {
    const { tokens } = storedAuth.parse(JSON.parse(credentials.authJson));
    const payload = tokens.access_token.split('.')[1] ?? '';
    const { exp } = claims.parse(JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')));
    // This is a local expiry check only. OpenAI still validates signature and account binding.
    if (exp * 1000 <= deadlineMs) throw new Error('expiry');
    return {
      type: 'chatgptAuthTokens' as const,
      accessToken: tokens.access_token,
      chatgptAccountId: tokens.account_id,
    };
  } catch {
    // A JSON or schema error can contain auth values. Never expose the cause.
    throw new Error('QUALIFICATION_CHATGPT_ACCESS_TOKEN_INVALID_OR_EXPIRING');
  }
}

export async function loginGoalQualification(
  client: Pick<CodexAppServerClient, 'request'>,
  auth: ReturnType<typeof readGoalQualificationAuth>,
) {
  try {
    const response = await client.request('account/login/start', auth);
    if (!z.object({ type: z.literal('chatgptAuthTokens') }).safeParse(response).success)
      throw new Error('response');
  } catch {
    throw new Error('QUALIFICATION_CHATGPT_LOGIN_FAILED');
  }
}
