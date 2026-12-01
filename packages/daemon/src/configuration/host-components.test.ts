import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type Dockerode from 'dockerode';
import { describe, expect, it, vi } from 'vitest';
import { createActionAuditRepository } from '../actions/audit-repository.js';
import { createProviderAccountStore } from '../provider-accounts/provider-account-store.js';
import { createTestConfiguration } from '../test-utils/configuration-helpers.js';
import { createTestContext } from '../test-utils/mock-helpers.js';
import {
  createHostConfigurationComponents,
  createReviewerImageSelector,
  hostConfigurationSettingsSchema,
  loadHostConfigurationSettings,
} from './host-components.js';
import { resolveLaunch } from './launch-resolver.js';

describe('configuration host composition', () => {
  it('loads single-agent acceptance without modifying the legacy host file', () => {
    const root = mkdtempSync(join(tmpdir(), 'autopod-host-settings-'));
    try {
      const host = join(root, 'configuration-host.json');
      const original = '{"skillRoots":[],"nativeGoalEvidence":[]}';
      writeFileSync(host, original);
      expect(loadHostConfigurationSettings(host).nativeGoalEvidence).toEqual([]);
      const sidecar = `${host}.native-goal-run-only.json`;
      const checks = {
        start: true,
        continuation: true,
        terminalEvidence: true,
        cancellation: true,
        confirmedTermination: true,
      };
      const identity = {
        runtime: 'codex',
        runtimeVersion: '0.171.0',
        imageDigest: `sha256:${'a'.repeat(64)}`,
        backend: 'sandbox',
        providerId: 'openai',
        accountId: 'fixture',
        observedAt: '2026-12-01T22:28:25.553Z',
        evidenceId: 'test',
      };
      const receipt = {
        ...identity,
        scope: 'run-only',
        environmentImageKey: 'b'.repeat(64),
        model: 'gpt-6.2-sol',
        checks: { ...checks, delegationDisabled: true, rootThreadUsage: true },
      };
      writeFileSync(sidecar, JSON.stringify([receipt]));
      expect(loadHostConfigurationSettings(host).nativeGoalEvidence).toEqual([receipt]);
      expect(readFileSync(host, 'utf8')).toBe(original);
      writeFileSync(
        sidecar,
        JSON.stringify([
          {
            ...identity,
            checks: {
              ...checks,
              usageIncludingEvaluator: true,
              resume: true,
              daemonRecovery: true,
            },
          },
        ]),
      );
      expect(() => loadHostConfigurationSettings(host)).toThrow('sidecar accepts only');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it('keeps HTML rendering opt-in, content-pinned and within existing operator resource ceilings', () => {
    const image = `sha256:${'a'.repeat(64)}`;
    expect(hostConfigurationSettingsSchema.parse({}).referenceRendererImage).toBeUndefined();
    expect(
      hostConfigurationSettingsSchema.safeParse({ referenceRendererImage: 'worker:latest' })
        .success,
    ).toBe(false);
    expect(
      hostConfigurationSettingsSchema.parse({ referenceRendererImage: image })
        .referenceRendererImage,
    ).toBe(image);
    expect(
      hostConfigurationSettingsSchema.safeParse({
        referenceRendererImage: image,
        docker: { limits: { memoryGb: 0.5, cpus: 1 } },
      }).success,
    ).toBe(false);
    expect(
      hostConfigurationSettingsSchema.safeParse({
        referenceRendererImage: image,
        docker: { limits: { memoryGb: 1, cpus: 0.5 } },
      }).success,
    ).toBe(false);
  });
  it('advertises accepted sandbox Goals and resolves them through the real host gates', async () => {
    const ctx = createTestContext();
    try {
      const fixture = createTestConfiguration(ctx.db);
      const ai = fixture.store.get('ai', 'ai');
      fixture.store.write({
        ...ai,
        expectedRevision: ai.revision,
        payload: {
          main: { providerAccountId: 'account', runtime: 'codex', model: 'gpt-6.1-sol' },
        },
      });
      const accounts = createProviderAccountStore(ctx.db);
      accounts.create({
        id: 'account',
        name: 'OpenAI',
        provider: 'openai',
        credentials: {
          provider: 'openai',
          authMode: 'chatgpt',
          authJson: '{"tokens":{"access_token":"fixture"}}',
        },
      });
      let recovery = true;
      Object.defineProperty(ctx.containerManager, 'supportsExecRecovery', { get: () => recovery });
      const settings = hostConfigurationSettingsSchema.parse({
        nativeGoalEvidence: [
          {
            runtime: 'codex',
            runtimeVersion: '0.160.1',
            imageDigest: `sha256:${'a'.repeat(64)}`,
            backend: 'sandbox',
            providerId: 'openai',
            observedAt: '2026-10-19T00:00:00Z',
            evidenceId: 'fixture-only',
            accountId: 'account',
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
          },
        ],
      });
      const accepted = `example.azurecr.io/autopod/environment@sha256:${'a'.repeat(64)}`;
      const unaccepted = `example.azurecr.io/autopod/environment@sha256:${'b'.repeat(64)}`;
      const lookup = vi
        .fn<(key: string, target: string, digest?: string) => Promise<string | null>>()
        .mockResolvedValue(unaccepted);
      const build = vi.fn();
      const components = createHostConfigurationComponents({
        db: ctx.db,
        logger: ctx.deps.logger,
        pods: ctx.podRepo,
        accounts,
        audit: createActionAuditRepository(ctx.db),
        cipher: { encrypt: (v) => v, decrypt: (v) => v },
        githubAuth: { resolveCredential: vi.fn(), getStatus: vi.fn() },
        azureDevOpsAuth: { getToken: vi.fn() },
        images: {
          resolveEnvironment: fixture.services.resolveEnvironment,
          buildEnvironmentImage: build,
          findEnvironmentImage: lookup,
        },
        reviewerManager: () => ctx.containerManager,
        sandboxEnabled: true,
        sandboxDefaultTier: 'M',
        settings,
        podManager: vi.fn(),
        admissionReady: () => ({ ready: true }),
      });
      const request = {
        repositoryId: 'repo-a',
        task: 'Native objective',
        intent: 'goal',
        selections: { githubAccessId: null },
        overrides: { execution: { target: 'sandbox' } },
      };
      expect(await components.routes.capabilities()).toMatchObject({
        nativeGoals: [
          {
            runtime: 'codex',
            accountId: 'account',
            backend: 'sandbox',
            available: true,
          },
        ],
      });
      await expect(resolveLaunch(request, components.resolution)).rejects.toMatchObject({
        code: 'GOAL_UNAVAILABLE',
        message: expect.stringContaining('not qualified'),
      });
      lookup.mockResolvedValue(null);
      await expect(resolveLaunch(request, components.resolution)).rejects.toMatchObject({
        code: 'GOAL_UNAVAILABLE',
        message: expect.stringContaining('No prepared image'),
      });
      lookup.mockResolvedValue(accepted);
      const frozen = await resolveLaunch(request, components.resolution);
      expect(frozen).toMatchObject({ intent: 'goal', nativeGoalImage: accepted });
      expect(lookup).toHaveBeenLastCalledWith(
        frozen.resolvedEnvironment.imageKey,
        'sandbox',
        undefined,
      );
      await expect(
        resolveLaunch(
          {
            ...request,
            overrides: {
              ...request.overrides,
              ai: {
                main: { providerAccountId: 'account', runtime: 'codex', model: 'gpt-6.2-sol' },
              },
            },
          },
          components.resolution,
        ),
      ).rejects.toMatchObject({ code: 'GOAL_UNAVAILABLE' });
      lookup.mockResolvedValue(unaccepted);
      await expect(components.launchConfiguration.prepareEnvironment(frozen)).resolves.toBe(
        accepted,
      );
      expect(build).not.toHaveBeenCalled();
      const record = settings.nativeGoalEvidence[0];
      if (!record) throw new Error('Missing fixture receipt');
      record.environmentImageKey = frozen.resolvedEnvironment.imageKey;
      lookup.mockImplementation(async (_key, _target, digest) => (digest ? accepted : unaccepted));
      await expect(resolveLaunch(request, components.resolution)).resolves.toMatchObject({
        nativeGoalImage: accepted,
      });
      expect(lookup).toHaveBeenLastCalledWith(
        frozen.resolvedEnvironment.imageKey,
        'sandbox',
        record.imageDigest,
      );
      await expect(
        resolveLaunch({ ...request, intent: 'task' }, components.resolution),
      ).resolves.not.toHaveProperty('nativeGoalImage');
      // Advisor requires the isolated image even without automated review phases.
      await expect(
        resolveLaunch(
          {
            ...request,
            intent: 'task',
            overrides: {
              execution: { target: 'sandbox' },
              ai: {
                advisor: {
                  mode: 'independent',
                  route: { providerAccountId: 'account', runtime: 'codex', model: 'gpt-6.1-sol' },
                },
              },
            },
          },
          components.resolution,
        ),
      ).rejects.toMatchObject({ code: 'REVIEWER_IMAGE_UNAVAILABLE' });
      await expect(
        resolveLaunch(
          {
            ...request,
            intent: 'task',
            overrides: {
              execution: { target: 'sandbox' },
              ai: { advisor: { mode: 'follow-main' } },
              workflow: { escalation: { askAi: { enabled: true } } },
            },
          },
          components.resolution,
        ),
      ).rejects.toMatchObject({ code: 'REVIEWER_IMAGE_UNAVAILABLE' });
      const {
        resume: _resume,
        daemonRecovery: _daemonRecovery,
        usageIncludingEvaluator: _evaluator,
        ...limited
      } = record.checks as typeof record.checks & {
        resume?: true;
        daemonRecovery?: true;
        usageIncludingEvaluator?: true;
      };
      settings.nativeGoalEvidence.splice(0, 1, {
        ...record,
        backend: 'sandbox',
        runtime: 'codex',
        scope: 'run-only',
        model: 'gpt-6.1-sol',
        environmentImageKey: frozen.resolvedEnvironment.imageKey,
        checks: { ...limited, rootThreadUsage: true, delegationDisabled: true },
      });
      expect(await components.routes.capabilities()).toMatchObject({
        nativeGoals: [{ scope: 'run-only', model: 'gpt-6.1-sol' }],
      });
      await expect(resolveLaunch(request, components.resolution)).resolves.toMatchObject({
        nativeGoalImage: accepted,
        nativeGoalRunOnly: true,
      });
      await expect(components.launchConfiguration.prepareEnvironment(frozen)).rejects.toMatchObject(
        { code: 'GOAL_UNAVAILABLE' },
      );
      const limitedRecord = settings.nativeGoalEvidence[0];
      if (!limitedRecord) throw new Error('Missing fixture run-only evidence');
      settings.nativeGoalEvidence.splice(0, 1, record, {
        ...limitedRecord,
        imageDigest: `sha256:${'b'.repeat(64)}`,
        observedAt: '2026-10-20T00:00:00Z',
      });
      lookup.mockImplementation(async (_key, _target, digest) =>
        digest === record.imageDigest ? accepted : unaccepted,
      );
      const preferred = await resolveLaunch(request, components.resolution);
      expect(preferred.nativeGoalImage).toBe(accepted);
      expect(preferred.nativeGoalRunOnly).toBeUndefined();
      recovery = false;
      expect(await components.routes.capabilities()).toMatchObject({ nativeGoals: [] });
      await expect(resolveLaunch(request, components.resolution)).rejects.toMatchObject({
        code: 'GOAL_UNAVAILABLE',
      });
    } finally {
      ctx.db.close();
    }
  });
  it('exposes actual backend limits while keeping closed admission and unenrolled PIM closed', async () => {
    const ctx = createTestContext();
    try {
      const fixture = createTestConfiguration(ctx.db);
      const accounts = createProviderAccountStore(ctx.db);
      accounts.create({
        id: 'account',
        name: 'Account',
        provider: 'anthropic',
        credentials: { provider: 'anthropic', apiKey: 'fixture-key' },
      });
      const githubAuth = {
        resolveCredential: vi.fn(async () => ({
          token: 'protected-fixture',
          username: 'operator',
        })),
        getStatus: vi.fn(),
      };
      const podManager = vi.fn(() => {
        throw new Error('Pod manager must not be called before cutover');
      });
      const components = createHostConfigurationComponents({
        db: ctx.db,
        logger: ctx.deps.logger,
        pods: ctx.podRepo,
        accounts,
        audit: createActionAuditRepository(ctx.db),
        cipher: { encrypt: (value) => `fixture:${value}`, decrypt: (value) => value.slice(8) },
        githubAuth,
        azureDevOpsAuth: { getToken: vi.fn() },
        images: {
          resolveEnvironment: fixture.services.resolveEnvironment,
          buildEnvironmentImage: vi.fn(),
        },
        reviewerManager: () => ctx.containerManager,
        docker: {
          info: async () => ({ MemTotal: 8 * 1024 ** 3, NCPU: 4 }),
        } as unknown as Dockerode,
        sandboxEnabled: false,
        sandboxDefaultTier: 'M',
        settings: hostConfigurationSettingsSchema.parse({
          reviewerImages: { local: `trusted/reviewer@sha256:${'a'.repeat(64)}` },
        }),
        podManager,
        admissionReady: () => ({ ready: false, reason: 'Cutover incomplete' }),
      });
      expect(components.scopedTools.pimRoutes).toBeUndefined();
      expect(await components.routes.capabilities()).toMatchObject({
        launchAvailable: false,
        nativeGoals: [],
        execution: [{ available: true, maxMemoryGb: 8 }, { available: false }],
      });
      expect(githubAuth.resolveCredential).not.toHaveBeenCalled();
      await expect(
        components.routes.admit?.(
          {},
          { userId: 'operator', actor: { type: 'human', userId: 'operator' } },
        ),
      ).rejects.toThrow('Cutover');
      expect(podManager).not.toHaveBeenCalled();
      const request = {
        repositoryId: 'repo-a',
        task: 'Review configuration',
        selections: { githubAccessId: null },
      };
      await expect(resolveLaunch(request, components.resolution)).resolves.toMatchObject({
        intent: 'task',
      });
      await expect(
        resolveLaunch({ ...request, intent: 'goal' }, components.resolution),
      ).rejects.toMatchObject({ code: 'GOAL_UNAVAILABLE' });
      await expect(
        components.routes.credentials?.create({
          name: 'Repackaged source token',
          purposes: ['build-env'],
          origins: ['https://service.example.test'],
          value: 'protected-fixture',
        }),
      ).rejects.toMatchObject({ code: 'SOURCE_CREDENTIAL_FORBIDDEN' });
      expect(ctx.db.prepare('SELECT COUNT(*) AS n FROM configuration_credentials').get()).toEqual({
        n: 0,
      });
    } finally {
      ctx.db.close();
    }
  });
});

describe('transient Docker host capacity (#665)', () => {
  const healthy = async () => ({ MemTotal: 8 * 1024 ** 3, NCPU: 4 });
  function setup(ctx: ReturnType<typeof createTestContext>) {
    const fixture = createTestConfiguration(ctx.db);
    const accounts = createProviderAccountStore(ctx.db);
    accounts.create({
      id: 'account',
      name: 'Account',
      provider: 'anthropic',
      credentials: { provider: 'anthropic', apiKey: 'fixture-key' },
    });
    return (info: () => Promise<unknown>) =>
      createHostConfigurationComponents({
        db: ctx.db,
        logger: ctx.deps.logger,
        pods: ctx.podRepo,
        accounts,
        audit: createActionAuditRepository(ctx.db),
        cipher: { encrypt: (value) => `fixture:${value}`, decrypt: (value) => value.slice(8) },
        githubAuth: {
          resolveCredential: vi.fn(async () => ({ token: 'protected-fixture', username: 'op' })),
          getStatus: vi.fn(),
        },
        azureDevOpsAuth: { getToken: vi.fn() },
        images: {
          resolveEnvironment: fixture.services.resolveEnvironment,
          buildEnvironmentImage: vi.fn(),
        },
        reviewerManager: () => ctx.containerManager,
        docker: { info } as unknown as Dockerode,
        sandboxEnabled: false,
        sandboxDefaultTier: 'M',
        settings: hostConfigurationSettingsSchema.parse({
          reviewerImages: { local: `trusted/reviewer@sha256:${'a'.repeat(64)}` },
        }),
        podManager: vi.fn(),
        admissionReady: () => ({ ready: true }),
      });
  }
  function compose(ctx: ReturnType<typeof createTestContext>, info: () => Promise<unknown>) {
    return setup(ctx)(info);
  }
  const request = {
    repositoryId: 'repo-a',
    task: 'Review configuration',
    selections: { githubAccessId: null },
  };

  it('admits launches and passes in-flight re-checks, but holds new containers while Docker cannot report host size', async () => {
    const ctx = createTestContext();
    try {
      const build = setup(ctx);
      const expected = await resolveLaunch(request, build(healthy).resolution);
      const components = build(async () => {
        throw new Error('Docker engine is busy');
      });
      const capabilities = (await components.routes.capabilities()) as {
        execution: Array<{ target: string; available: boolean; hostCapacity?: unknown }>;
      };
      expect(capabilities.execution.find((item) => item.target === 'local')).toMatchObject({
        available: true,
        hostCapacity: {
          state: 'unverified',
          probeFailure: { kind: 'error', message: 'Docker engine is busy' },
        },
      });

      // Admission and preview: admitted with the same frozen allocation and digest.
      const admitted = await resolveLaunch(request, components.resolution);
      expect(admitted.resolvedExecution).toEqual(expected.resolvedExecution);
      expect(admitted.digest).toBe(expected.digest);

      // In-flight re-checks (validation retry resume, runtime priming, MCP proxy).
      await expect(
        components.launchConfiguration.assertCurrentCapabilities(admitted),
      ).resolves.toBeUndefined();

      // Provisioning gate: transient, typed and carrying the underlying failure.
      await expect(
        components.launchConfiguration.assertExecutionCapacity?.(admitted),
      ).rejects.toMatchObject({
        code: 'EXECUTION_CAPACITY_UNVERIFIED',
        statusCode: 503,
        hostCapacity: { state: 'unverified', probeFailure: { kind: 'error' } },
      });
    } finally {
      ctx.db.close();
    }
  });

  it('keeps a request that cannot fit the reported host a permanent refusal', async () => {
    const ctx = createTestContext();
    try {
      const components = compose(ctx, healthy);
      await expect(
        resolveLaunch(
          { ...request, overrides: { execution: { main: { memoryGb: 16 } } } },
          components.resolution,
        ),
      ).rejects.toMatchObject({ code: 'ALLOCATION_UNSUPPORTED' });
      const admitted = await resolveLaunch(request, components.resolution);
      await expect(
        components.launchConfiguration.assertExecutionCapacity?.(admitted),
      ).resolves.toBeUndefined();
    } finally {
      ctx.db.close();
    }
  });
});

describe('reviewer image selection', () => {
  const pinned = (c: string) => `registry.test/autopod-node22@sha256:${c.repeat(64)}`;
  const logger = { warn: vi.fn() };

  it('prefers the configured image over the registry fallback', async () => {
    const fallback = vi.fn(async () => pinned('b'));
    const select = createReviewerImageSelector({
      configured: { local: pinned('a') },
      fallback,
      logger,
    });
    await expect(select('local')).resolves.toBe(pinned('a'));
    expect(fallback).not.toHaveBeenCalled();
  });

  it('caches a resolved fallback and re-resolves after it expires', async () => {
    let clock = 0;
    const fallback = vi.fn(async () => pinned('b')).mockResolvedValueOnce(pinned('c'));
    const select = createReviewerImageSelector({
      configured: {},
      fallback,
      logger,
      now: () => clock,
    });
    await expect(select('local')).resolves.toBe(pinned('c'));
    await expect(select('local')).resolves.toBe(pinned('c'));
    expect(fallback).toHaveBeenCalledTimes(1);
    clock += 11 * 60_000;
    await expect(select('local')).resolves.toBe(pinned('b'));
    expect(fallback).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['no fallback is wired', undefined],
    ['the registry fails', vi.fn(async () => Promise.reject(new Error('registry down')))],
    ['the fallback is not digest-pinned', vi.fn(async () => 'registry.test/autopod-node22:latest')],
  ])('reports the reviewer image unavailable when %s', async (_case, fallback) => {
    const select = createReviewerImageSelector({ configured: {}, fallback, logger });
    await expect(select('sandbox')).rejects.toMatchObject({
      code: 'REVIEWER_IMAGE_UNAVAILABLE',
      statusCode: 503,
    });
  });

  it('does not cache failures', async () => {
    const fallback = vi
      .fn(async () => pinned('b'))
      .mockRejectedValueOnce(new Error('registry down'));
    const select = createReviewerImageSelector({ configured: {}, fallback, logger });
    await expect(select('local')).rejects.toMatchObject({ code: 'REVIEWER_IMAGE_UNAVAILABLE' });
    await expect(select('local')).resolves.toBe(pinned('b'));
  });
});
