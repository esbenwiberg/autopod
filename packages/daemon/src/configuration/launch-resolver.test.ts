import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createProviderAccountStore } from '../provider-accounts/provider-account-store.js';
import {
  createTestConfiguration,
  insertConfigurationTestPod,
} from '../test-utils/configuration-helpers.js';
import { createTestDb } from '../test-utils/mock-helpers.js';
import { resolveLaunchAgentRoute } from './agent-route-resolution.js';
import { createConfigurationStore } from './configuration-store.js';
import { deriveLaunch } from './derive-launch.js';
import { resolveLaunchExecutionSettings } from './launch-execution-settings.js';
import { configurationDigest, resolveLaunch } from './launch-resolver.js';
import { createLaunchSnapshotRepository } from './launch-snapshot.js';
import { proposeLaunchProfile, saveLaunchProfile } from './save-launch-profile.js';

describe('launch resolution and snapshots', () => {
  let db: Database.Database;
  beforeEach(() => {
    db = createTestDb();
  });
  afterEach(() => {
    db.close();
  });
  it('admits checked artifacts only with their required validation phases', async () => {
    const { services, store } = createTestConfiguration(db);
    const contract = {
      contractVersion: 1,
      title: 'Scoped validation',
      dependsOn: [],
      scenarios: [
        // biome-ignore lint/suspicious/noThenProperty: contract scenario schema
        { id: 'scenario', given: ['Source'], when: ['Tested'], then: ['Proven'] },
      ],
      requiredFacts: [
        {
          id: 'unit',
          proves: ['scenario'],
          kind: 'unit-test',
          artifact: { path: 'test.js', change: 'update' },
          command: 'node --test test.js',
        },
      ],
      humanReview: [],
      externalChecks: [{ id: 'foundation', check: 'Docker suite', expectedExecutor: 'CI' }],
    };
    const request = { repositoryId: 'repo-a', task: 'Validate this artifact', work: { contract } };
    for (const workflow of [
      { output: 'pr', validationPhases: ['facts'] },
      { output: 'artifact', validationPhases: ['test'] },
    ]) {
      await expect(
        resolveLaunch({ ...request, overrides: { workflow } }, services),
      ).rejects.toMatchObject({
        code: 'EXTERNAL_CHECK_WORKFLOW_UNSUPPORTED',
      });
    }
    const config = await resolveLaunch(
      {
        ...request,
        overrides: { workflow: { output: 'artifact', validationPhases: ['facts'] } },
      },
      services,
    );
    const snapshots = createLaunchSnapshotRepository(db, store);
    snapshots.admit({
      config,
      requestDigest: 'external-check-scope',
      createPod: () => insertConfigurationTestPod(db, 'external-check-scope'),
    });
    expect(snapshots.get('external-check-scope')?.work.contract?.externalChecks).toEqual(
      contract.externalChecks,
    );
  });

  it.each([
    ['claude', 'claude-opus-5-5'],
    ['codex', 'gpt-6.2-sol'],
    ['codex', 'gpt-6.3-astra'],
  ] as const)('freezes Fast for the %s primary without defaulting old launch snapshots', async (runtime, model) => {
    const { services, store } = createTestConfiguration(db);
    const request = { repositoryId: 'repo-a', task: 'Worker' };
    const original = await resolveLaunch(request, services);
    expect(original.ai).not.toHaveProperty('mainFastMode');
    const main = { ...original.ai.main, runtime, model };
    const standard = await resolveLaunch({ ...request, overrides: { ai: { main } } }, services);
    const fasterRequest = { ...request, overrides: { ai: { main, mainFastMode: true } } };
    const fast = await resolveLaunch(fasterRequest, services);
    expect(fast.digest).not.toBe(standard.digest);
    expect(fast.ai).toMatchObject({ main, mainFastMode: true });
    const snapshots = createLaunchSnapshotRepository(db, store);
    snapshots.admit({
      config: fast,
      requestDigest: 'fast-mode',
      createPod: () => insertConfigurationTestPod(db, 'fast-mode'),
    });
    expect(snapshots.get('fast-mode')).toEqual(fast);
    await expect(
      resolveLaunch({ ...fasterRequest, expectedDigest: standard.digest }, services),
    ).rejects.toMatchObject({ code: 'CONFIG_CHANGED' });
    await expect(
      resolveLaunch({ ...fasterRequest, intent: 'goal' }, services),
    ).rejects.toMatchObject({ code: 'FAST_MODE_UNSUPPORTED' });
    await expect(
      resolveLaunch(
        {
          ...request,
          overrides: { ai: { main: { ...main, model: 'not-fast' }, mainFastMode: true } },
        },
        services,
      ),
    ).rejects.toMatchObject({ code: 'FAST_MODE_UNSUPPORTED' });
  });

  it('rejects Fast on a third-party Codex provider and accepts an explicit override to turn it off', async () => {
    const { services } = createTestConfiguration(db);
    const request = { repositoryId: 'repo-a', task: 'Worker' };
    const original = await resolveLaunch(request, services);
    services.resolveAgentRoute = async (route) => ({
      accountId: route.providerAccountId,
      providerId: 'openrouter',
      adapter: 'openrouter',
      createdAt: '2026-09-13T00:00:00Z',
    });
    const main = { ...original.ai.main, runtime: 'codex' as const, model: 'gpt-6.2-sol' };
    await expect(
      resolveLaunch(
        {
          ...request,
          overrides: { ai: { main, mainFastMode: true } },
        },
        services,
      ),
    ).rejects.toMatchObject({ code: 'FAST_MODE_UNSUPPORTED' });
    const standard = await resolveLaunch(
      {
        ...request,
        overrides: { ai: { main, mainFastMode: false } },
      },
      services,
    );
    expect(standard.ai.mainFastMode).toBe(false);
  });

  it('dependency-audit-acceptance freezes opt-in policies without defaulting old snapshots', async () => {
    const { services, store } = createTestConfiguration(db);
    const request = { repositoryId: 'repo-a', task: 'Check dependencies' };
    const snapshots = createLaunchSnapshotRepository(db, store);
    const settings = (launch: Awaited<ReturnType<typeof resolveLaunch>>) =>
      resolveLaunchExecutionSettings(launch, { image: 'fixture' });
    const old = await resolveLaunch(request, services);
    snapshots.admit({
      config: old,
      requestDigest: 'audit-off',
      createPod: () => insertConfigurationTestPod(db, 'audit-off'),
    });
    expect(old.repository?.setup).not.toHaveProperty('dependencyAudit');
    expect(settings(old)).not.toHaveProperty('dependencyAudit');
    expect(old.provenance['repository.setup.dependencyAudit']).toEqual({ source: 'default' });
    const { digest: _, ...oldBody } = old;
    const beforeAuditProvenance = {
      ...oldBody,
      provenance: { ...oldBody.provenance },
    };
    delete beforeAuditProvenance.provenance['repository.setup.dependencyAudit'];
    const legacy = { ...beforeAuditProvenance, digest: configurationDigest(beforeAuditProvenance) };
    snapshots.admit({
      config: legacy,
      requestDigest: 'audit-unrecorded',
      createPod: () => insertConfigurationTestPod(db, 'audit-unrecorded'),
    });
    expect(snapshots.get('audit-unrecorded')).toEqual(legacy);

    const launches = [];
    for (const failOn of [undefined, 'never', 'critical', 'high', 'moderate', 'low'] as const) {
      const audit = { tool: 'npm' as const, ...(failOn && { failOn }) };
      const launch = await resolveLaunch(
        { ...request, overrides: { repositorySetup: { dependencyAudit: audit } } },
        services,
      );
      launches.push(launch.digest);
      expect(launch.repository?.setup.dependencyAudit).toEqual(audit);
      expect(settings(launch).dependencyAudit).toEqual({ tool: 'npm', failOn: failOn ?? 'never' });
    }
    expect(new Set([old.digest, ...launches]).size).toBe(7);
    await expect(
      resolveLaunch(
        // @ts-expect-error simulate a client sending an unsupported policy
        {
          ...request,
          overrides: { repositorySetup: { dependencyAudit: { tool: 'npm', failOn: 'info' } } },
        },
        services,
      ),
    ).rejects.toThrow();

    const save = (failOn: 'high' | 'low') => {
      const repository = store.get('repository', 'repo-a');
      store.write({
        ...repository,
        expectedRevision: repository.revision,
        payload: {
          ...repository.payload,
          setups: repository.payload.setups.map((setup) => ({
            ...setup,
            dependencyAudit: { tool: 'npm', failOn },
          })),
        },
      });
    };
    save('high');
    const frozen = await resolveLaunch(request, services);
    snapshots.admit({
      config: frozen,
      requestDigest: 'audit-high',
      createPod: () => insertConfigurationTestPod(db, 'audit-high'),
    });
    save('low');
    expect(settings(await resolveLaunch(request, services)).dependencyAudit?.failOn).toBe('low');
    const stored = snapshots.get('audit-high');
    if (!stored) throw new Error('Expected frozen audit snapshot');
    expect(settings(stored).dependencyAudit?.failOn).toBe('high');
    expect(snapshots.get('audit-off')).toEqual(old);
  });
  it('freezes Advisor-only fallback accounts and preserves old snapshot absence', async () => {
    const { services, store } = createTestConfiguration(db);
    const old = await resolveLaunch({ repositoryId: 'repo-a', task: 'Old' }, services);
    expect(old.ai).not.toHaveProperty('advisor');
    const snapshots = createLaunchSnapshotRepository(db, store);
    snapshots.admit({
      config: old,
      requestDigest: 'old',
      createPod: () => insertConfigurationTestPod(db, 'old-advisor'),
    });
    expect(snapshots.get('old-advisor')).toEqual(old);
    expect(snapshots.get('old-advisor')?.digest).toBe(old.digest);
    const derived = deriveLaunch(old, {
      source: { podId: 'old-advisor', digest: old.digest, kind: 'follow-up' },
      task: 'Next',
    });
    expect(derived.ai).toEqual(old.ai);
    expect(derived.ai).not.toHaveProperty('advisor');
    expect(old.digest).toBe(snapshots.get('old-advisor')?.digest);

    const resolve = vi.spyOn(services, 'resolveAgentRoute');
    const route = {
      ...old.ai.main,
      providerAccountId: 'advisor',
      failover: [
        {
          providerAccountId: 'advisor-fallback',
          runtime: old.ai.main.runtime,
          model: old.ai.main.model,
          reasoningEffort: old.ai.main.reasoningEffort,
        },
      ],
      maxHops: 1,
    };
    const config = await resolveLaunch(
      {
        repositoryId: 'repo-a',
        task: 'Consult',
        overrides: { ai: { advisor: { mode: 'independent', route } } },
      },
      services,
    );
    expect(config.agentAccounts.advisor?.accountId).toBe('advisor');
    expect(config.agentAccounts['advisor-fallback']?.accountId).toBe('advisor-fallback');
    expect(resolve.mock.calls.map(([target]) => target.providerAccountId)).toContain(
      'advisor-fallback',
    );
    expect(config.ai.main).toEqual(old.ai.main);
    expect(config.ai.reviewer).toEqual(old.ai.reviewer);
  });
  it('rejects unsafe or missing Advisor-only fallback accounts during launch', async () => {
    const { services } = createTestConfiguration(db);
    const accounts = createProviderAccountStore(db);
    accounts.create({
      id: 'account',
      name: 'Main',
      provider: 'anthropic',
      credentials: { provider: 'anthropic', apiKey: 'fixture' },
    });
    accounts.create({
      id: 'unsafe',
      name: 'Source credential',
      provider: 'copilot',
      credentials: { provider: 'copilot', token: 'fixture' },
    });
    services.resolveAgentRoute = async (route) => resolveLaunchAgentRoute(route, accounts);
    for (const providerAccountId of ['missing', 'unsafe']) {
      await expect(
        resolveLaunch(
          {
            repositoryId: 'repo-a',
            task: 'Consult',
            overrides: {
              ai: {
                advisor: {
                  mode: 'independent',
                  route: {
                    providerAccountId: 'account',
                    runtime: 'claude',
                    model: 'sonnet',
                    failover: [
                      {
                        providerAccountId,
                        runtime: providerAccountId === 'unsafe' ? 'copilot' : 'claude',
                        model: 'fallback',
                      },
                    ],
                    maxHops: 1,
                  },
                },
              },
            },
          },
          services,
        ),
      ).rejects.toThrow();
    }
  });
  it('requires explicit supported findings policy and preserves ordinary defaults', async () => {
    const { services } = createTestConfiguration(db);
    const base = await resolveLaunch({ repositoryId: 'repo-a', task: 'Investigate' }, services);
    expect(base.workflow.completion).toBe('approval');
    for (const output of ['artifact', 'none'] as const) {
      const config = await resolveLaunch(
        {
          repositoryId: 'repo-a',
          task: 'Investigate',
          overrides: {
            workflow: { completion: 'accept-findings', output, validationPhases: [] },
          },
        },
        services,
      );
      expect(config.workflow.completion).toBe('accept-findings');
    }
    for (const invalid of [
      { output: 'pr' as const },
      { output: 'branch' as const },
      { agentMode: 'interactive' as const },
      { intent: 'goal' as const },
      { validationPhases: ['test' as const] },
      { advisoryBrowserQaEnabled: true },
    ])
      await expect(
        resolveLaunch(
          {
            repositoryId: 'repo-a',
            task: 'Investigate',
            overrides: {
              workflow: {
                completion: 'accept-findings',
                output: 'artifact',
                validationPhases: [],
                ...invalid,
              },
            },
          },
          services,
        ),
      ).rejects.toMatchObject({ code: 'FINDINGS_WORKFLOW_INCOMPATIBLE' });
    expect(
      (await resolveLaunch({ repositoryId: 'repo-a', task: 'Investigate' }, services)).digest,
    ).toBe(base.digest);
  });
  it('freezes findings at admission and rejects incompatible re-digested snapshots before pod creation', async () => {
    const { services, store } = createTestConfiguration(db);
    const config = await resolveLaunch(
      {
        repositoryId: 'repo-a',
        task: 'Investigate',
        overrides: {
          workflow: { completion: 'accept-findings', output: 'none', validationPhases: [] },
        },
      },
      services,
    );
    const snapshots = createLaunchSnapshotRepository(db, store);
    const createPod = vi.fn(() => insertConfigurationTestPod(db, 'findings-launch'));
    snapshots.admit({ config, requestDigest: 'findings-request', createPod });
    expect(snapshots.get('findings-launch')).toEqual(config);
    expect(
      db.prepare("SELECT completion_policy FROM pods WHERE id='findings-launch'").get(),
    ).toEqual({ completion_policy: 'accept-findings' });
    for (const change of [
      { output: 'pr' as const },
      { intent: 'goal' as const },
      { agentMode: 'interactive' as const },
      { validationPhases: ['test' as const] },
      { advisoryBrowserQaEnabled: true },
    ]) {
      const { digest: _, ...body } = config;
      const changed = {
        ...body,
        workflow: { ...body.workflow, ...change },
        ...(change.intent ? { intent: change.intent } : {}),
      };
      const rejected = vi.fn();
      expect(() =>
        snapshots.admit({
          config: { ...changed, digest: configurationDigest(changed) },
          requestDigest: 'invalid',
          createPod: rejected,
        }),
      ).toThrow();
      expect(rejected).not.toHaveBeenCalled();
    }
  });
  it('shares profile categories without sharing repository identity', async () => {
    const { services } = createTestConfiguration(db);
    const a = await resolveLaunch({ repositoryId: 'repo-a', task: 'Fix' }, services);
    const b = await resolveLaunch({ repositoryId: 'repo-b', task: 'Fix' }, services);
    expect(a.environment).toEqual(b.environment);
    expect(a.profileId).toBe(b.profileId);
    expect(a.githubAccess[0]?.repositoryIds).toEqual(['repo-a']);
    expect(b.githubAccess[0]?.repositoryIds).toEqual(['repo-b']);
    expect(a.digest).not.toBe(b.digest);
  });
  it('freezes task-specific handoff and context without adding them to a reusable profile', async () => {
    const { services, store } = createTestConfiguration(db);
    const work = {
      baseBranch: 'release',
      handoffInstructions: 'Follow this reviewed plan',
      specFiles: [],
      specContextFiles: [{ path: 'brief.md', content: 'Required behavior' }],
    };
    const launch = await resolveLaunch({ repositoryId: 'repo-a', task: 'Fix', work }, services);
    expect(launch.work).toEqual(work);
    const changed = await resolveLaunch(
      {
        repositoryId: 'repo-a',
        task: 'Fix',
        work: { ...work, handoffInstructions: 'Changed plan' },
      },
      services,
    );
    expect(changed.digest).not.toBe(launch.digest);
    const proposal = proposeLaunchProfile(launch, { profile: 'Reusable' }, store);
    expect(JSON.stringify(proposal)).not.toContain('Required behavior');
    await expect(
      resolveLaunch(
        {
          repositoryId: 'repo-a',
          task: 'Fix',
          work: { specContextFiles: [{ path: '../escape', content: '' }] },
        },
        services,
      ),
    ).rejects.toThrow();
  });
  it('rejects the legacy host deployment runner during preview', async () => {
    const { services, store } = createTestConfiguration(db);
    const repo = store.get('repository', 'repo-a');
    store.write({
      kind: 'repository',
      id: repo.id,
      name: repo.name,
      expectedRevision: repo.revision,
      payload: {
        ...repo.payload,
        setups: repo.payload.setups.map((setup) => ({
          ...setup,
          integrations: {
            ...setup.integrations,
            deployment: { enabled: true, env: {}, allowedScripts: ['deploy.sh'] },
          },
        })),
      },
    });
    await expect(
      resolveLaunch({ repositoryId: 'repo-a', task: 'Work' }, services),
    ).rejects.toMatchObject({ code: 'DEPLOYMENT_ISOLATION_UNAVAILABLE' });
  });
  it('rejects retired test-pipeline and advanced-action fields from composable entities', () => {
    const { services, store } = createTestConfiguration(db);
    const repo = store.get('repository', 'repo-a');
    const setup = repo.payload.setups[0];
    if (!setup) throw new Error('Missing fixture setup');
    expect(() =>
      store.write({
        kind: 'repository',
        id: repo.id,
        name: repo.name,
        expectedRevision: repo.revision,
        payload: {
          ...repo.payload,
          setups: repo.payload.setups.map((value) =>
            value.id === setup.id
              ? {
                  ...value,
                  integrations: {
                    ...value.integrations,
                    testPipeline: {
                      enabled: true,
                      testRepo: 'https://dev.azure.com/example/test/_git/fixture',
                      testPipelineId: 1,
                    },
                  },
                }
              : value,
          ),
        },
      }),
    ).toThrow();
    const workflow = store.get('workflow', 'flow');
    expect(() =>
      store.write({
        kind: 'workflow',
        id: workflow.id,
        name: workflow.name,
        expectedRevision: workflow.revision,
        payload: { ...workflow.payload, advancedActionPolicyId: 'old-actions' },
      }),
    ).toThrow();
    expect(services.store.get('repository', repo.id).revision).toBe(repo.revision);
  });
  it('preserves sidecar defaults when saving a profile and lets a launch explicitly clear them', async () => {
    const { services, store } = createTestConfiguration(db);
    const environment = store.get('environment', 'env');
    store.write({
      id: environment.id,
      kind: 'environment',
      name: environment.name,
      expectedRevision: environment.revision,
      payload: {
        ...environment.payload,
        sidecars: [
          {
            id: 'database',
            type: 'postgres',
            image: `postgres@sha256:${'a'.repeat(64)}`,
            startup: 'on-demand',
            version: '16',
            port: 5432,
          },
        ],
      },
    });
    const launch = await resolveLaunch(
      { repositoryId: 'repo-a', task: 'Develop', requiredSidecarIds: ['database'] },
      services,
    );
    const proposal = proposeLaunchProfile(launch, { profile: 'Database development' }, store);
    expect(proposal.writes.map((write) => write.kind)).toEqual(['profile']);
    const saved = saveLaunchProfile(db, store, proposal, proposal.digest);
    expect(saved.payload.requiredSidecarIds).toEqual(['database']);
    const next = await resolveLaunch(
      { repositoryId: 'repo-b', profileId: saved.id, task: 'Reuse' },
      services,
    );
    expect(next.requiredSidecarIds).toEqual(['database']);
    expect(Object.keys(next.resolvedExecution.sidecars)).toEqual(['database']);
    const cleared = await resolveLaunch(
      { repositoryId: 'repo-b', profileId: saved.id, task: 'No database', requiredSidecarIds: [] },
      services,
    );
    expect(cleared.resolvedExecution.sidecars).toEqual({});
  });
  it('replaces AI coherently and clears optional access', async () => {
    const { services, store } = createTestConfiguration(db);
    store.write({
      id: 'other-ai',
      kind: 'ai',
      name: 'Other AI',
      payload: {
        main: { providerAccountId: 'openai-account', runtime: 'codex', model: 'gpt-5.4' },
      },
    });
    const result = await resolveLaunch(
      {
        repositoryId: 'repo-a',
        task: 'Fix',
        selections: { aiId: 'other-ai', githubAccessId: null, toolPackIds: [] },
        overrides: { execution: { main: { memoryGb: 8 } }, pim: [] },
      },
      services,
    );
    expect(result.ai.main).toMatchObject({
      runtime: 'codex',
      providerAccountId: 'openai-account',
      model: 'gpt-5.4',
    });
    expect(result.githubAccess).toEqual([]);
    expect(result.execution.main).toEqual({ memoryGb: 8, cpus: null, storageGb: null });
    expect(result.provenance['execution.main']?.source).toBe('override');
  });
  it('does not silently discard commands, incompatible tools or unavailable credentials', async () => {
    const { services } = createTestConfiguration(db);
    await expect(
      resolveLaunch(
        {
          repositoryId: 'repo-a',
          task: 'Fix',
          overrides: { repositorySetup: { buildCommand: null } },
        },
        services,
      ),
    ).rejects.toThrow('buildCommand');
    await expect(
      resolveLaunch(
        {
          repositoryId: 'repo-a',
          task: 'Fix',
          overrides: { toolPacks: [{ requiredCapabilities: ['python'] }] },
        },
        services,
      ),
    ).rejects.toThrow('python');
    services.resolveAgentRoute = vi.fn(async () => {
      throw new Error('Account revoked');
    });
    await expect(resolveLaunch({ repositoryId: 'repo-a', task: 'Fix' }, services)).rejects.toThrow(
      'Account revoked',
    );
  });
  it('pins fetched tool content and rejects conflicting names', async () => {
    const { services } = createTestConfiguration(db);
    const pack = {
      skills: [{ name: 'test', source: { type: 'local', path: '/fixture/skill.md' } }],
    };
    const result = await resolveLaunch(
      { repositoryId: 'repo-a', task: 'Fix', overrides: { toolPacks: [pack, pack] } },
      services,
    );
    expect(services.skillContent).toHaveBeenCalledTimes(1);
    expect(result.toolContents['skill:test']?.content).toBe('# Fixed skill content');
    await expect(
      resolveLaunch(
        {
          repositoryId: 'repo-a',
          task: 'Fix',
          overrides: {
            toolPacks: [
              pack,
              { skills: [{ name: 'test', source: { type: 'inline', content: 'different' } }] },
            ],
          },
        },
        services,
      ),
    ).rejects.toThrow('Conflicting');
  });
  it('rejects a stale preview and edits made during asynchronous discovery', async () => {
    const { services, store } = createTestConfiguration(db);
    const request = { repositoryId: 'repo-a', task: 'Fix' };
    const preview = await resolveLaunch(request, services);
    const env = store.get('environment', 'env');
    store.write({
      ...env,
      expectedRevision: env.revision,
      payload: { ...env.payload, template: 'node24' },
    });
    await expect(
      resolveLaunch({ ...request, expectedDigest: preview.digest }, services),
    ).rejects.toThrow('after preview');
    services.githubRepositories = vi.fn(async () => {
      const current = store.get('environment', 'env');
      store.write({ ...current, expectedRevision: current.revision });
      return ['repo-a'];
    });
    await expect(resolveLaunch(request, services)).rejects.toThrow('after preview');
  });
  it('atomically stores the original snapshot, deduplicates and survives store recreation', async () => {
    const { services, store } = createTestConfiguration(db);
    const request = { repositoryId: 'repo-a', task: 'Fix' };
    const config = await resolveLaunch(request, services);
    const snapshots = createLaunchSnapshotRepository(db, store);
    const createPod = vi.fn(() => insertConfigurationTestPod(db, 'pod-snapshot'));
    const input = {
      config,
      requestId: 'req-1',
      requestDigest: configurationDigest(request),
      createPod,
    };
    expect(snapshots.admit(input)).toEqual({ podId: 'pod-snapshot', created: true });
    const env = store.get('environment', 'env');
    store.write({ ...env, expectedRevision: 1, payload: { ...env.payload, template: 'node24' } });
    expect(snapshots.admit(input).created).toBe(false);
    expect(createPod).toHaveBeenCalledTimes(1);
    expect(() => snapshots.admit({ ...input, requestDigest: 'different' })).toThrow(
      'different payload',
    );
    const reopened = createLaunchSnapshotRepository(db, createConfigurationStore(db));
    expect(reopened.get('pod-snapshot')).toEqual(config);
    const copy = reopened.get('pod-snapshot');
    if (copy) copy.environment.template = 'python312';
    expect(reopened.get('pod-snapshot')?.environment.template).toBe('node22');
    expect(() => snapshots.admit({ ...input, requestId: 'req-2' })).toThrow('after preview');
  });
  it('rolls back pod creation if snapshot insertion fails and detects corruption', async () => {
    const { services, store } = createTestConfiguration(db);
    const config = await resolveLaunch({ repositoryId: 'repo-a', task: 'Fix' }, services);
    const snapshots = createLaunchSnapshotRepository(db, store);
    expect(() =>
      snapshots.admit({
        config,
        requestDigest: 'request',
        createPod: () => {
          insertConfigurationTestPod(db, 'rollback');
          throw new Error('attempt insert failed');
        },
      }),
    ).toThrow('attempt insert failed');
    expect(db.prepare('SELECT 1 FROM pods WHERE id=?').get('rollback')).toBeUndefined();
    snapshots.admit({
      config,
      requestDigest: 'request',
      createPod: () => insertConfigurationTestPod(db, 'corrupt'),
    });
    db.prepare('UPDATE pod_launch_snapshots SET digest=? WHERE pod_id=?').run('bad', 'corrupt');
    expect(() => snapshots.get('corrupt')).toThrow('integrity');
  });
});
