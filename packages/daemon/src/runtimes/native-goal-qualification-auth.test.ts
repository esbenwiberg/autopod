import type { ProviderAccount } from '@autopod/shared';
import { expect, it, vi } from 'vitest';
import {
  loginGoalQualification,
  readGoalQualificationAuth,
} from './native-goal-qualification-auth.js';

const now = 1_800_000_000_000;
const access = (expiry: number) =>
  `fixture.${Buffer.from(JSON.stringify({ exp: expiry })).toString('base64url')}.fixture`;
const account = (expiry: number): ProviderAccount => ({
  id: 'fixture-account',
  name: 'fixture',
  provider: 'openai',
  credentials: {
    provider: 'openai',
    authMode: 'chatgpt',
    authJson: JSON.stringify({
      tokens: {
        account_id: 'account',
        access_token: access(expiry),
        refresh_token: 'not-for-sandbox',
        id_token: 'also-not-for-sandbox',
      },
    }),
  },
  failoverPolicy: null,
  lastAuthenticatedAt: null,
  lastUsedAt: null,
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
});

it('sends only an access token and workspace binding over the app-server RPC', async () => {
  const expiry = now / 1000 + 500;
  const auth = readGoalQualificationAuth(account(expiry), now + 240_000, now);
  const request = vi.fn().mockResolvedValue({ type: 'chatgptAuthTokens' });
  await loginGoalQualification({ request }, auth);
  expect(request).toHaveBeenCalledExactlyOnceWith('account/login/start', {
    type: 'chatgptAuthTokens',
    accessToken: access(expiry),
    chatgptAccountId: 'account',
  });
});

it('refuses an access token that will expire during the run, without echoing credentials', () => {
  expect(() => readGoalQualificationAuth(account(now / 1000 + 100), now + 240_000, now)).toThrow(
    /^QUALIFICATION_CHATGPT_ACCESS_TOKEN_INVALID_OR_EXPIRING$/,
  );
});

it('drops credential-bearing response data and errors', async () => {
  const auth = readGoalQualificationAuth(account(now / 1000 + 500), now + 240_000, now);
  const request = vi
    .fn()
    .mockRejectedValueOnce(new Error(auth.accessToken))
    .mockResolvedValueOnce({ secret: auth.accessToken });
  await expect(loginGoalQualification({ request }, auth)).rejects.toThrow(
    /^QUALIFICATION_CHATGPT_LOGIN_FAILED$/,
  );
  await expect(loginGoalQualification({ request }, auth)).rejects.toThrow(
    /^QUALIFICATION_CHATGPT_LOGIN_FAILED$/,
  );
});
