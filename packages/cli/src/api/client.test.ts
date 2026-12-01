import {
  AuthError,
  AutopodError,
  InvalidStateTransitionError,
  PodNotFoundError,
  ProfileNotFoundError,
  ValidationError,
} from '@autopod/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AutopodClient, DaemonUnreachableError } from './client.js';

// Mock undici's fetch
const mockFetch = vi.fn();
vi.mock('undici', () => ({
  fetch: (...args: unknown[]) => mockFetch(...args),
}));

function jsonResponse(data: unknown, status = 200): object {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get: (name: string) => (name === 'content-type' ? 'application/json' : null),
    },
    json: () => Promise.resolve(data),
    text: () => Promise.resolve(JSON.stringify(data)),
  };
}

function errorResponse(status: number, body: object = {}): object {
  return {
    ok: false,
    status,
    headers: {
      get: () => 'application/json',
    },
    json: () => Promise.resolve(body),
    text: () => Promise.resolve(JSON.stringify(body)),
  };
}

describe('AutopodClient', () => {
  let client: AutopodClient;
  const getToken = vi.fn().mockResolvedValue('test-token');

  beforeEach(() => {
    vi.clearAllMocks();
    client = new AutopodClient({ baseUrl: 'http://localhost:3100', getToken });
  });

  it('fails closed on an old daemon instead of falling back from budgeted checks to ordinary checks', async () => {
    mockFetch.mockResolvedValueOnce(errorResponse(404, { error: 'Not Found' }));
    await expect(
      client.checkRetainedCandidate('pod', 'request', {
        expectedGeneration: 2,
        expectedResultHash: 'a'.repeat(64),
        candidateHead: 'b'.repeat(40),
        reason: 'Select exact source for independent checks',
        testBudget: {
          seconds: 1800,
          reason: 'One finite extension to the outer test command timeout',
        },
      }),
    ).rejects.toThrow();
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(mockFetch.mock.calls[0]?.[0]).toBe(
      'http://localhost:3100/pods/pod/retained-continuation/request/check-budgeted',
    );
  });

  it('uses only the versioned Rework route, retains exact request payload, and fails closed on old daemons', async () => {
    const input = { requestKey: 'stable-key', generation: 4, guidance: 'Retain the earlier edits' };
    mockFetch.mockResolvedValueOnce(jsonResponse({ ...input, settledAt: null, error: null }));
    await client.requestRework('full-pod-id', input);
    expect(mockFetch).toHaveBeenLastCalledWith(
      'http://localhost:3100/pods/full-pod-id/rework-v1',
      expect.objectContaining({ method: 'POST', body: JSON.stringify(input) }),
    );
    mockFetch.mockResolvedValueOnce(errorResponse(404, { error: 'Not Found' }));
    await expect(client.requestRework('full-pod-id', input)).rejects.toThrow();
    expect(mockFetch).toHaveBeenCalledTimes(2);
    mockFetch.mockResolvedValueOnce(jsonResponse({ eligible: false }));
    await client.getReworkEligibility('full-pod-id');
    expect(mockFetch.mock.calls[2]?.[0]).toBe(
      'http://localhost:3100/pods/full-pod-id/rework-v1/eligibility',
    );
    mockFetch.mockResolvedValueOnce(jsonResponse({ requestKey: input.requestKey }));
    await client.getReworkRequest('full-pod-id', input.requestKey);
    expect(mockFetch.mock.calls[3]?.[0]).toBe(
      'http://localhost:3100/pods/full-pod-id/rework-v1/requests/stable-key',
    );
    mockFetch.mockResolvedValueOnce(jsonResponse({ id: 'grant' }));
    await client.authorizeRetry(
      'full-pod-id',
      'decision-key',
      'Inspected failure',
      'worker',
      'displayed',
    );
    expect(JSON.parse(mockFetch.mock.calls[4]?.[1].body)).toMatchObject({
      expectedFailureId: 'displayed',
      stage: 'worker',
    });
  });

  it('keeps failure-bound retries separate from exact rewrite-repair authorization', async () => {
    const rewriteRepair = {
      recoveryId: 'repair-request',
      candidateHead: 'a'.repeat(40),
      candidateTree: 'b'.repeat(40),
    };
    mockFetch.mockResolvedValueOnce(jsonResponse({ id: 'ordinary-grant' }));
    await client.authorizeRetry('pod', 'ordinary', 'Inspected failure', 'validation', 'failure-id');
    expect(mockFetch.mock.calls[0]?.[0]).toBe(
      'http://localhost:3100/pods/pod/retry-authorizations',
    );
    expect(JSON.parse(mockFetch.mock.calls[0]?.[1].body)).toEqual({
      requestKey: 'ordinary',
      reason: 'Inspected failure',
      expectedFailureId: 'failure-id',
    });
    mockFetch.mockResolvedValueOnce(jsonResponse({ stage: 'validation', rewriteRepair }));
    await client.authorizeRetry('pod', 'repair', 'Inspected repair', 'validation', rewriteRepair);
    expect(mockFetch.mock.calls[1]?.[0]).toBe(
      'http://localhost:3100/pods/pod/retry-authorizations/rewrite-repair',
    );
    expect(JSON.parse(mockFetch.mock.calls[1]?.[1].body)).toEqual({
      requestKey: 'repair',
      reason: 'Inspected repair',
      rewriteRepair,
    });
    mockFetch.mockResolvedValueOnce(jsonResponse({ stage: 'validation' }));
    await expect(
      client.authorizeRetry('pod', 'unconfirmed', 'Inspected repair', 'validation', rewriteRepair),
    ).rejects.toThrow('Server did not confirm the exact rewrite repair retry target');
    await expect(
      client.authorizeRetry('pod', 'wrong-stage', 'Inspected repair', 'worker', rewriteRepair),
    ).rejects.toThrow('Rewrite repair retry targets require validation stage');
    expect(mockFetch).toHaveBeenCalledTimes(3);
  });

  it('replays the same raw attachment bytes after one auth refresh', async () => {
    const bytes = Buffer.from([0x89, 0xff, 0, 0x50]);
    mockFetch
      .mockResolvedValueOnce(errorResponse(401))
      .mockResolvedValue(new Response(null, { status: 204 }));
    await client.uploadInputFile('inputs-11111111-1111-4111-a111-111111111111', 0, bytes);
    expect(mockFetch).toHaveBeenCalledTimes(2);
    for (const call of mockFetch.mock.calls) {
      expect(call[1].headers['Content-Type']).toBe('application/octet-stream');
      expect(call[1].body).toBe(bytes);
    }
  });

  describe('createSession', () => {
    it('sends POST to /pods', async () => {
      const pod = { id: 'abc12345', profileName: 'test', task: 'do stuff', status: 'queued' };
      mockFetch.mockResolvedValueOnce(jsonResponse(pod));

      const result = await client.createSession({ profileName: 'test', task: 'do stuff' });

      expect(result).toEqual(pod);
      expect(mockFetch).toHaveBeenCalledWith(
        'http://localhost:3100/pods',
        expect.objectContaining({
          method: 'POST',
          headers: expect.objectContaining({
            Authorization: 'Bearer test-token',
          }),
        }),
      );
    });
  });

  describe('listSessions', () => {
    it('sends GET to /pods with query params', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse([]));

      await client.listSessions({ status: 'running', profile: 'myproj' });

      expect(mockFetch).toHaveBeenCalledWith(
        'http://localhost:3100/pods?status=running&profile=myproj',
        expect.objectContaining({ method: 'GET' }),
      );
    });

    it('sends GET to /pods without query params', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse([]));

      await client.listSessions();

      expect(mockFetch).toHaveBeenCalledWith(
        'http://localhost:3100/pods',
        expect.objectContaining({ method: 'GET' }),
      );
    });

    it('sends comma-separated statuses, limit, and compact query params', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse([]));

      await client.listSessions({ status: 'running,failed', limit: 25, compact: true });

      expect(mockFetch).toHaveBeenCalledWith(
        'http://localhost:3100/pods?status=running%2Cfailed&limit=25&compact=true',
        expect.objectContaining({ method: 'GET' }),
      );
    });

    it('encodes since in the pod list query params', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse([]));

      await client.listSessions({ since: '2026-01-01T00:00:00.000Z' });

      expect(mockFetch).toHaveBeenCalledWith(
        'http://localhost:3100/pods?since=2026-01-01T00%3A00%3A00.000Z',
        expect.objectContaining({ method: 'GET' }),
      );
    });
  });

  describe('getSession', () => {
    it('fetches a single pod', async () => {
      const pod = { id: 'abc12345', status: 'running' };
      mockFetch.mockResolvedValueOnce(jsonResponse(pod));

      const result = await client.getSession('abc12345');
      expect(result).toEqual(pod);
    });
  });

  describe('getPodDiff', () => {
    it('fetches the authenticated diff route and preserves the response', async () => {
      const diff = { files: [], stats: { added: 0, removed: 0, changed: 0 }, commits: [] };
      mockFetch.mockResolvedValueOnce(jsonResponse(diff));

      expect(await client.getPodDiff('pod/id')).toEqual(diff);
      expect(mockFetch).toHaveBeenCalledWith(
        'http://localhost:3100/pods/pod%2Fid/diff',
        expect.objectContaining({
          method: 'GET',
          headers: expect.objectContaining({ Authorization: 'Bearer test-token' }),
        }),
      );
    });
  });

  describe('logs', () => {
    it('logs use persisted events', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse([{ type: 'status', timestamp: '2026-06-02T08:00:00.000Z', message: 'Ready' }]),
      );

      const result = await client.getSessionEvents('abc12345');

      expect(result).toEqual([
        { type: 'status', timestamp: '2026-06-02T08:00:00.000Z', message: 'Ready' },
      ]);
      expect(mockFetch).toHaveBeenCalledWith(
        'http://localhost:3100/pods/abc12345/events',
        expect.objectContaining({ method: 'GET' }),
      );
    });
  });

  describe('sendMessage', () => {
    it('sends POST with message body', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(undefined, 204));

      await client.sendMessage('abc12345', 'hello');

      expect(mockFetch).toHaveBeenCalledWith(
        'http://localhost:3100/pods/abc12345/message',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ message: 'hello' }),
        }),
      );
    });
  });

  describe('approveSession', () => {
    it('sends POST to approve endpoint', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(undefined, 204));

      await client.approveSession('abc12345', { squash: true });

      expect(mockFetch).toHaveBeenCalledWith(
        'http://localhost:3100/pods/abc12345/approve',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ squash: true }),
        }),
      );
    });
  });

  describe('profiles', () => {
    it('lists profiles', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse([{ name: 'test' }]));
      const result = await client.listProfiles();
      expect(result).toEqual([{ name: 'test' }]);
    });

    it('creates a profile', async () => {
      const profile = { name: 'new-proj' };
      mockFetch.mockResolvedValueOnce(jsonResponse(profile));
      const result = await client.createProfile(profile);
      expect(result).toEqual(profile);
    });

    it('deletes a profile', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(undefined, 204));
      await client.deleteProfile('old-proj');
      expect(mockFetch).toHaveBeenCalledWith(
        'http://localhost:3100/profiles/old-proj',
        expect.objectContaining({ method: 'DELETE' }),
      );
    });
  });

  describe('provider accounts', () => {
    it('lists provider accounts with a provider filter', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse([{ id: 'team-openai' }]));

      const result = await client.listProviderAccounts({ provider: 'openai' });

      expect(result).toEqual([{ id: 'team-openai' }]);
      expect(mockFetch).toHaveBeenCalledWith(
        'http://localhost:3100/provider-accounts?provider=openai',
        expect.objectContaining({ method: 'GET' }),
      );
    });

    it('creates provider accounts', async () => {
      const account = { id: 'team-openai', name: 'Team OpenAI', provider: 'openai' };
      mockFetch.mockResolvedValueOnce(jsonResponse(account, 201));

      const result = await client.createProviderAccount({
        name: 'Team OpenAI',
        provider: 'openai',
      });

      expect(result).toEqual(account);
      expect(mockFetch).toHaveBeenCalledWith(
        'http://localhost:3100/provider-accounts',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ name: 'Team OpenAI', provider: 'openai' }),
        }),
      );
    });

    it('links provider accounts to profiles', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse({ account: { id: 'team-openai' }, profile: { name: 'my-app' } }),
      );

      await client.linkProviderAccount('team-openai', 'my-app', {
        clearLegacyCredentials: true,
      });

      expect(mockFetch).toHaveBeenCalledWith(
        'http://localhost:3100/provider-accounts/team-openai/link-profile',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({
            profileName: 'my-app',
            clearLegacyCredentials: true,
          }),
        }),
      );
    });

    it('imports provider accounts from legacy profile credentials', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse({
          account: { id: 'team-openai' },
          linkedProfiles: [{ name: 'my-app' }],
          legacyCredentialsCleared: true,
        }),
      );

      await client.importProviderAccountFromProfile({
        profileName: 'legacy-profile',
        accountName: 'Team OpenAI',
        linkProfileNames: ['my-app'],
        clearLegacyCredentials: true,
      });

      expect(mockFetch).toHaveBeenCalledWith(
        'http://localhost:3100/provider-accounts/import-from-profile',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({
            profileName: 'legacy-profile',
            accountName: 'Team OpenAI',
            linkProfileNames: ['my-app'],
            clearLegacyCredentials: true,
          }),
        }),
      );
    });
  });

  describe('scheduled job templates', () => {
    it('lists scheduled job templates', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse([{ id: 'tmpl-1', name: 'Log triage' }]));

      const result = await client.listScheduledJobTemplates();

      expect(result).toEqual([{ id: 'tmpl-1', name: 'Log triage' }]);
      expect(mockFetch).toHaveBeenCalledWith(
        'http://localhost:3100/scheduled-job-templates',
        expect.objectContaining({ method: 'GET' }),
      );
    });

    it('creates a scheduled job template', async () => {
      const template = { id: 'tmpl-1', name: 'Log triage', prompt: 'Check logs' };
      mockFetch.mockResolvedValueOnce(jsonResponse(template, 201));

      const result = await client.createScheduledJobTemplate({
        name: 'Log triage',
        prompt: 'Check logs',
      });

      expect(result).toEqual(template);
      expect(mockFetch).toHaveBeenCalledWith(
        'http://localhost:3100/scheduled-job-templates',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ name: 'Log triage', prompt: 'Check logs' }),
        }),
      );
    });
  });

  describe('bulk operations', () => {
    it('approves all validated', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse({ approved: ['a', 'b'] }));
      const result = await client.approveAllValidated();
      expect(result.approved).toEqual(['a', 'b']);
    });

    it('kills all failed', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse({ killed: ['c'] }));
      const result = await client.killAllFailed();
      expect(result.killed).toEqual(['c']);
    });
  });

  describe('token telemetry repair', () => {
    it('dry-runs by default and sends the explicit apply confirmation', async () => {
      const report = {
        mode: 'dry-run',
        repairedPods: 1,
        partialPods: 0,
        skippedPods: 0,
        entries: [],
      };
      mockFetch.mockResolvedValue(jsonResponse(report));

      await client.repairTokenTelemetry();
      expect(mockFetch).toHaveBeenLastCalledWith(
        'http://localhost:3100/admin/token-telemetry/repair',
        expect.objectContaining({ method: 'POST', body: JSON.stringify({ apply: false }) }),
      );

      await client.repairTokenTelemetry(true);
      expect(mockFetch).toHaveBeenLastCalledWith(
        'http://localhost:3100/admin/token-telemetry/repair',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({
            apply: true,
            confirmation: 'APPLY_TOKEN_TELEMETRY_REPAIR',
          }),
        }),
      );
    });
  });

  describe('health check', () => {
    it('returns health info', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse({ status: 'ok', version: '1.0.0' }));
      const result = await client.checkHealth();
      expect(result.version).toBe('1.0.0');
    });
  });

  describe('continueProvider', () => {
    it('requests explicit profile-primary recovery', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse({ ok: true, action: 'primary-provider' }));

      const result = await client.continueProvider('failed-pod', { primary: true });

      expect(result).toEqual({ ok: true, action: 'primary-provider' });
      expect(mockFetch).toHaveBeenCalledWith(
        'http://localhost:3100/pods/failed-pod/continue-provider',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ primary: true }),
        }),
      );
    });

    it('preserves provider-limit continuation without a target', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse({ ok: true, action: 'same-provider' }));

      await client.continueProvider('paused-pod');

      expect(mockFetch).toHaveBeenCalledWith(
        'http://localhost:3100/pods/paused-pod/continue-provider',
        expect.objectContaining({ method: 'POST', body: undefined }),
      );
    });
  });

  describe('acceptUnmeasuredUsage', () => {
    it('posts the owner reason and optional expected attempt', async () => {
      const response = {
        receipt: { id: 'receipt-1', providerAttemptOrdinal: 1 },
        continuation: 'queued',
      };
      mockFetch.mockResolvedValueOnce(jsonResponse(response));

      const result = await client.acceptUnmeasuredUsage('paused-pod', {
        reason: 'Codex refused before any output',
        attempt: 1,
      });

      expect(result).toEqual(response);
      expect(mockFetch).toHaveBeenCalledWith(
        'http://localhost:3100/pods/paused-pod/accept-unmeasured-usage',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ reason: 'Codex refused before any output', attempt: 1 }),
        }),
      );
    });

    it('omits the attempt when not supplied', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse({ receipt: { id: 'r', providerAttemptOrdinal: 2 }, continuation: 'queued' }),
      );

      await client.acceptUnmeasuredUsage('paused-pod', { reason: 'Refused before usage' });

      expect(mockFetch).toHaveBeenCalledWith(
        'http://localhost:3100/pods/paused-pod/accept-unmeasured-usage',
        expect.objectContaining({ body: JSON.stringify({ reason: 'Refused before usage' }) }),
      );
    });
  });

  it('returns build logs from a daemon that exposes the route', async () => {
    mockFetch.mockResolvedValueOnce(
      new Response('build output\n', { headers: { 'content-type': 'text/plain' } }),
    );
    await expect(client.getSessionLogs('abc', true)).resolves.toBe('build output\n');
    expect(mockFetch).toHaveBeenCalledWith(
      'http://localhost:3100/pods/abc/logs?build=true',
      expect.objectContaining({ method: 'GET' }),
    );
  });

  describe('error mapping', () => {
    it('maps 401 to AuthError', async () => {
      mockFetch.mockResolvedValue(errorResponse(401, { message: 'unauthorized' }));
      await expect(client.listSessions()).rejects.toThrow(AuthError);
    });

    it('maps 404 on pods to PodNotFoundError', async () => {
      mockFetch.mockResolvedValueOnce(errorResponse(404, { message: 'not found' }));
      await expect(client.getSession('abc')).rejects.toThrow(PodNotFoundError);
    });

    it('reports an unavailable build-log route without claiming the pod is missing', async () => {
      mockFetch.mockResolvedValueOnce(
        errorResponse(404, {
          message: 'Route GET:/pods/abc/logs?build=true not found',
          error: 'Not Found',
        }),
      );
      await expect(client.getSessionLogs('abc', true)).rejects.toMatchObject({
        code: 'BUILD_LOGS_UNAVAILABLE',
        statusCode: 404,
        message:
          'Build logs are unavailable. Inspect recorded outcomes with `ap status <id>` or `ap logs <id>`.',
      });
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it.each([
      { error: 'POD_NOT_FOUND' },
      { code: 'POD_NOT_FOUND' },
    ])('preserves an explicit missing-pod error from a build-log route (%j)', async (body) => {
      mockFetch.mockResolvedValueOnce(errorResponse(404, body));
      await expect(client.getSessionLogs('abc', true)).rejects.toThrow(PodNotFoundError);
    });

    it('maps 404 on profiles to ProfileNotFoundError', async () => {
      mockFetch.mockResolvedValueOnce(errorResponse(404, { message: 'not found' }));
      await expect(client.getProfile('nope')).rejects.toThrow(ProfileNotFoundError);
    });

    it('maps 409 with from/to to InvalidStateTransitionError', async () => {
      mockFetch.mockResolvedValueOnce(
        errorResponse(409, { message: 'bad transition', from: 'queued', to: 'complete' }),
      );
      await expect(client.approveSession('abc')).rejects.toThrow(InvalidStateTransitionError);
    });

    it('maps 422 to ValidationError', async () => {
      mockFetch.mockResolvedValueOnce(errorResponse(422, { message: 'bad input' }));
      await expect(client.createSession({ profileName: '', task: '' })).rejects.toThrow(
        ValidationError,
      );
    });

    it('maps 500 to AutopodError', async () => {
      mockFetch.mockResolvedValueOnce(errorResponse(500, { message: 'boom', code: 'INTERNAL' }));
      await expect(client.listSessions()).rejects.toThrow(AutopodError);
    });

    it('preserves daemon error fields for agent-readable series rejections', async () => {
      mockFetch.mockResolvedValueOnce(
        errorResponse(400, {
          error: 'Brief "API" depends on unknown brief "core". Check depends_on.',
          code: 'UNKNOWN_SERIES_DEPENDENCY',
        }),
      );

      const rejection = client.createSeries({
        seriesName: 'broken-series',
        profile: 'test',
        briefs: [{ title: 'API', task: 'Add API.', dependsOn: ['core'] }],
      });

      await expect(rejection).rejects.toMatchObject({
        message: 'Brief "API" depends on unknown brief "core". Check depends_on.',
        code: 'UNKNOWN_SERIES_DEPENDENCY',
        statusCode: 400,
      });
    });

    it('maps network error to DaemonUnreachableError', async () => {
      mockFetch.mockRejectedValueOnce(new Error('ECONNREFUSED'));
      await expect(client.checkHealth()).rejects.toThrow(DaemonUnreachableError);
    });
  });

  describe('token refresh on 401', () => {
    it('retries once on 401 with fresh token', async () => {
      const pod = { id: 'abc', status: 'running' };
      mockFetch
        .mockResolvedValueOnce(errorResponse(401, { message: 'expired' }))
        .mockResolvedValueOnce(jsonResponse(pod));

      getToken.mockResolvedValueOnce('old-token').mockResolvedValueOnce('new-token');

      const result = await client.getSession('abc');
      expect(result).toEqual(pod);
      expect(mockFetch).toHaveBeenCalledTimes(2);
    });
  });
});
