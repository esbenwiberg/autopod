import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type ConfigurationEntity,
  type CreateInputBundleRequest,
  configurationPayloadSchemas,
  type DispatchPreview,
  type EffectiveLaunchConfig,
  type InputFile,
  type LaunchRequest,
  launchRequestSchema,
} from '@autopod/shared';
import { Command } from 'commander';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AutopodClient } from '../api/client.js';
import { saveLaunchReceipt } from '../config/launch-store.js';
import { registerLaunchCommand } from './launch.js';
import { buildLaunchRequest } from './launch-request.js';

function entity(
  kind: ConfigurationEntity['kind'],
  id: string,
  name: string,
  payload: unknown,
): ConfigurationEntity {
  return {
    kind,
    id,
    name,
    payload: configurationPayloadSchemas[kind].parse(payload),
    revision: 1,
    createdAt: '2026-09-13T00:00:00Z',
    updatedAt: '2026-09-13T00:00:00Z',
    archived: false,
  } as ConfigurationEntity;
}
const entries = [
  entity('repository', 'repo', 'Project', {
    provider: 'github',
    remote: 'https://github.com/owner/project',
    setups: [{ id: 'web', name: 'Website' }],
    defaultSetupId: 'web',
  }),
  entity('ai', 'new-ai', 'Alternative AI', {
    main: { providerAccountId: 'new-account', runtime: 'codex', model: 'gpt-5.5' },
  }),
  entity('toolPack', 'one', 'First tools', {}),
  entity('toolPack', 'two', 'Second tools', {}),
  entity('environment', 'new-env', 'Other environment', { template: 'node22' }),
];
const lookup = vi.fn(async (kind: ConfigurationEntity['kind']) =>
  entries.filter((item) => item.kind === kind),
);
const folders: string[] = [];
function temporary() {
  const dir = mkdtempSync(join(tmpdir(), 'autopod-launch-cli-'));
  folders.push(dir);
  return dir;
}
afterEach(() => {
  vi.restoreAllMocks();
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

describe('shared launch request CLI', () => {
  it.each([true, false])('reports a Docker host-capacity wait on %s (preview)', async (preview) => {
    const reason = 'Docker host capacity is unverified. New containers wait in the queue.';
    const client = {
      listConfigurations: lookup,
      resolveLaunch: vi.fn(async () => ({
        digest: 'a'.repeat(64),
        execution: { target: 'local' },
      })),
      previewDispatch: vi.fn(async () => ({ status: 'clear' })),
      getConfigurationCapabilities: vi.fn(async () => ({
        execution: [
          { target: 'local', available: true, hostCapacity: { state: 'unverified', reason } },
        ],
      })),
      launchPod: vi.fn(async () => ({ id: 'created', status: 'queued', executionTarget: 'local' })),
    };
    const program = new Command().exitOverride();
    registerLaunchCommand(
      program,
      () => client as unknown as AutopodClient,
      () => 'receipt',
    );
    const stdout = vi.spyOn(console, 'log').mockImplementation(() => {});
    const stderr = vi.spyOn(console, 'error').mockImplementation(() => {});
    await program.parseAsync([
      'node',
      'ap',
      'run',
      '--repo',
      'Project',
      '--task',
      'Implement',
      '--json',
      ...(preview ? ['--preview'] : []),
    ]);
    expect(client.launchPod).toHaveBeenCalledTimes(preview ? 0 : 1);
    expect(client.getConfigurationCapabilities).toHaveBeenCalledOnce();
    expect(stderr).toHaveBeenCalledWith(reason);
    expect(stdout).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(stdout.mock.calls[0]?.[0]))).toMatchObject(
      preview ? { digest: 'a'.repeat(64) } : { id: 'created', status: 'queued' },
    );
  });
  it('uploads references before preview and retries a lost launch without rereading local files', async () => {
    const directory = temporary();
    const file = join(directory, 'wireframe.html');
    writeFileSync(file, 'original reference');
    let uploadedFiles: InputFile[] = [];
    const id = 'inputs-11111111-1111-4111-a111-111111111111';
    const client = {
      listConfigurations: lookup,
      createInputBundle: vi.fn(async (request: CreateInputBundleRequest) => {
        uploadedFiles = request.files;
        return { id, digest: 'b'.repeat(64), files: uploadedFiles, status: 'uploading' };
      }),
      uploadInputFile: vi.fn(),
      sealInputBundle: vi.fn(async () => ({
        id,
        digest: 'b'.repeat(64),
        files: uploadedFiles,
        status: 'sealed',
      })),
      previewDispatch: vi.fn(async () => null),
      resolveLaunch: vi.fn(async () => ({ digest: 'a'.repeat(64) })),
      launchPod: vi
        .fn()
        .mockRejectedValueOnce(new Error('Lost launch response'))
        .mockResolvedValue({ id: 'created' }),
    };
    let saved: LaunchRequest | undefined;
    const program = new Command().exitOverride();
    registerLaunchCommand(
      program,
      () => client as unknown as AutopodClient,
      (request) => {
        saved = request;
        return 'receipt';
      },
    );
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(
      program.parseAsync([
        'node',
        'ap',
        'run',
        '--repo',
        'Project',
        '--task',
        'Implement',
        '--attach',
        file,
        '--json',
      ]),
    ).rejects.toThrow('Lost launch response');
    expect(client.uploadInputFile).toHaveBeenCalledWith(
      expect.any(String),
      0,
      Buffer.from('original reference'),
    );
    expect(saved?.work?.inputBundle?.files[0]?.path).toBe('wireframe.html');
    const config = join(directory, 'launch.json');
    writeFileSync(config, JSON.stringify(saved));
    writeFileSync(file, 'changed after launch');
    client.createInputBundle.mockClear();
    client.resolveLaunch.mockClear();
    const retry = new Command().exitOverride();
    registerLaunchCommand(
      retry,
      () => client as unknown as AutopodClient,
      () => 'receipt',
    );
    await retry.parseAsync(['node', 'ap', 'run', '--config', config, '--json']);
    expect(client.createInputBundle).not.toHaveBeenCalled();
    expect(client.resolveLaunch).not.toHaveBeenCalled();
    expect(client.launchPod.mock.calls[1]?.[0]).toEqual(saved);
  });
  it('describes source branches and the output branch truthfully', () => {
    const program = new Command();
    registerLaunchCommand(program, vi.fn());
    const help = program.commands[0]?.helpInformation();
    expect(help).toContain('published remote branch name');
    expect(help).toContain('Output branch');
    expect(help).not.toContain('branch or revision');
  });
  it.each([
    'startBranch',
    'baseBranch',
  ] as const)('rejects invalid %s before preview or admission', async (field) => {
    for (const value of [
      'a'.repeat(40),
      'B'.repeat(64),
      'main~1',
      'main^',
      'main@{1}',
      'main..other',
    ]) {
      for (const preview of [false, true]) {
        for (const fileInput of [false, true]) {
          const client = {
            listConfigurations: lookup,
            previewDispatch: vi.fn(async () => null),
            resolveLaunch: vi.fn(),
            launchPod: vi.fn(),
          };
          const save = vi.fn();
          const log = vi.spyOn(console, 'log').mockImplementation(() => {});
          const program = new Command().exitOverride();
          registerLaunchCommand(program, () => client as unknown as AutopodClient, save);
          const file = join(temporary(), 'request.json');
          writeFileSync(
            file,
            JSON.stringify({ repositoryId: 'repo', task: 'Task', work: { [field]: value } }),
          );
          const args = fileInput
            ? ['--config', file]
            : [
                '--repo',
                'Project',
                '--task',
                'Task',
                field === 'startBranch' ? '--start-branch' : '--base-branch',
                value,
              ];
          await expect(
            program.parseAsync(['node', 'ap', 'run', ...args, ...(preview ? ['--preview'] : [])]),
          ).rejects.toThrow(`work.${field}`);
          expect(save).not.toHaveBeenCalled();
          expect(client.launchPod).not.toHaveBeenCalled();
          expect(client.resolveLaunch).not.toHaveBeenCalled();
          expect(log).not.toHaveBeenCalled();
        }
      }
    }
  });
  it.each([false, true])('checks inherited effective sources (preview=%s)', async (preview) => {
    const client = {
      getPodLaunchConfiguration: vi.fn(async () => ({
        digest: 'a'.repeat(64),
        profileId: 'profile',
        task: 'Task',
        repository: { id: 'repo', setup: { id: 'web' } },
      })),
      previewDispatch: vi.fn(async () => null),
      resolveLaunch: vi.fn(async () => ({ work: { startBranch: 'a'.repeat(40) } })),
      launchPod: vi.fn(),
    };
    const save = vi.fn();
    const program = new Command().exitOverride();
    registerLaunchCommand(program, () => client as unknown as AutopodClient, save);
    await expect(
      program.parseAsync([
        'node',
        'ap',
        'run',
        '--from-pod',
        'parent',
        ...(preview ? ['--preview'] : []),
      ]),
    ).rejects.toThrow('work.startBranch');
    expect(save).not.toHaveBeenCalled();
    expect(client.launchPod).not.toHaveBeenCalled();
  });
  it('replays old exact SHA receipts unchanged without discovery', async () => {
    const request = {
      repositoryId: 'repo',
      task: 'Task',
      work: { startBranch: 'a'.repeat(40) },
      requestId: 'saved',
      expectedDigest: 'b'.repeat(64),
      referenceRepositories: [],
    };
    const file = join(temporary(), 'saved.json');
    const original = JSON.stringify(request);
    writeFileSync(file, original);
    const client = {
      previewDispatch: vi.fn(async () => null),
      resolveLaunch: vi.fn(),
      listConfigurations: vi.fn(),
      launchPod: vi.fn(async () => ({ id: 'test-pod' })),
    };
    const save = vi.fn(() => file);
    const program = new Command().exitOverride();
    registerLaunchCommand(program, () => client as unknown as AutopodClient, save);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await program.parseAsync(['node', 'ap', 'run', '--config', file]);
    expect(client.launchPod).toHaveBeenCalledWith(request);
    expect(client.resolveLaunch).not.toHaveBeenCalled();
    expect(client.listConfigurations).not.toHaveBeenCalled();
    expect(readFileSync(file, 'utf8')).toBe(original);
    const preview = new Command().exitOverride();
    registerLaunchCommand(preview, () => client as unknown as AutopodClient, save);
    await expect(
      preview.parseAsync(['node', 'ap', 'run', '--config', file, '--preview']),
    ).rejects.toThrow('work.startBranch');
    expect(client.launchPod).toHaveBeenCalledOnce();
    expect(save).toHaveBeenCalledOnce();
    expect(readFileSync(file, 'utf8')).toBe(original);
  });
  it('preserves reference SHA, output branch and task evidence on a valid launch', async () => {
    const sha = 'a'.repeat(40);
    const client = {
      listConfigurations: lookup,
      previewDispatch: vi.fn(async () => null),
      resolveLaunch: vi.fn(async (request: LaunchRequest) => ({
        ...request,
        digest: 'b'.repeat(64),
      })),
      launchPod: vi.fn(async () => ({ id: 'test-pod' })),
    };
    const program = new Command().exitOverride();
    const save = vi.fn(() => 'receipt.json');
    registerLaunchCommand(program, () => client as unknown as AutopodClient, save);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await program.parseAsync([
      'node',
      'ap',
      'run',
      '--repo',
      'Project',
      '--task',
      sha,
      '--reference',
      `Project=${sha}`,
      '--branch',
      sha,
      '--start-branch',
      'feature/prep.v2',
      '--base-branch',
      'release/v2',
      '--json',
    ]);
    expect(client.launchPod).toHaveBeenCalledWith(
      expect.objectContaining({
        task: sha,
        referenceRepositories: [{ repositoryId: 'repo', ref: sha, access: 'read' }],
        work: { branch: sha, startBranch: 'feature/prep.v2', baseBranch: 'release/v2' },
      }),
    );
    expect(save).toHaveBeenCalledOnce();
  });
  it('selects an original source snapshot without looking up mutable profile names', async () => {
    const client = {
      getPodLaunchConfiguration: vi.fn(async () => ({
        digest: 'a'.repeat(64),
        profileId: 'archived-profile',
        task: 'Original task',
        repository: { id: 'repo', setup: { id: 'web' } },
      })),
      listConfigurations: vi.fn(),
      previewDispatch: vi.fn(async () => null),
      resolveLaunch: vi.fn(async (request: LaunchRequest) => request),
      launchPod: vi.fn(),
    };
    const program = new Command().exitOverride();
    registerLaunchCommand(program, () => client as unknown as AutopodClient, vi.fn());
    vi.spyOn(console, 'log').mockImplementation(() => {});
    await program.parseAsync([
      'node',
      'ap',
      'run',
      '--from-pod',
      'parent',
      '--task',
      'Follow-up',
      '--preview',
      '--json',
    ]);
    expect(client.resolveLaunch).toHaveBeenCalledWith(
      expect.objectContaining({
        task: 'Follow-up',
        profileId: 'archived-profile',
        source: { podId: 'parent', digest: 'a'.repeat(64), configuration: 'original' },
      }),
    );
    expect(client.listConfigurations).not.toHaveBeenCalled();
    expect(client.launchPod).not.toHaveBeenCalled();
  });
  it('resolves research through the same configuration preview with artifact output', async () => {
    const client = {
      listConfigurations: lookup,
      previewDispatch: vi.fn(async () => null),
      resolveLaunch: vi.fn(async () => ({
        workflow: { output: 'artifact', completion: 'accept-findings' },
      })),
      launchPod: vi.fn(),
    };
    const program = new Command().exitOverride();
    registerLaunchCommand(program, () => client as unknown as AutopodClient, vi.fn(), {
      name: 'research',
      output: 'artifact',
    });
    vi.spyOn(console, 'log').mockImplementation(() => {});
    await program.parseAsync([
      'node',
      'ap',
      'research',
      '--repo',
      'Project',
      '--task',
      'Investigate',
      '--preview',
      '--json',
    ]);
    expect(client.resolveLaunch).toHaveBeenCalledWith(
      expect.objectContaining({
        repositoryId: 'repo',
        overrides: { workflow: { output: 'artifact', completion: 'accept-findings' } },
      }),
    );
    expect(client.launchPod).not.toHaveBeenCalled();
  });
  it('builds an explicit repository history workspace through the shared schema', async () => {
    const client = {
      listConfigurations: lookup,
      previewDispatch: vi.fn(async () => null),
      resolveLaunch: vi.fn(async (request: LaunchRequest) => launchRequestSchema.parse(request)),
      launchPod: vi.fn(),
    };
    const program = new Command().exitOverride();
    registerLaunchCommand(program, () => client as unknown as AutopodClient, vi.fn(), {
      name: 'history',
      analysis: 'history',
    });
    vi.spyOn(console, 'log').mockImplementation(() => {});
    await program.parseAsync([
      'node',
      'ap',
      'history',
      '--repo',
      'Project',
      '--failures',
      '--limit',
      '200',
      '--preview',
      '--json',
    ]);
    expect(client.resolveLaunch).toHaveBeenCalledWith(
      expect.objectContaining({
        repositoryId: 'repo',
        intent: 'task',
        work: {
          analysis: { kind: 'history', scope: 'repository', limit: 200, failuresOnly: true },
        },
        overrides: {
          workflow: expect.objectContaining({
            agentMode: 'interactive',
            output: 'branch',
            completion: 'approval',
          }),
        },
      }),
    );
    expect(client.launchPod).not.toHaveBeenCalled();
  });
  it('preserves the shared desktop launch fixture and absent optional categories on file replay', async () => {
    const fixture: unknown = JSON.parse(
      readFileSync(
        new URL('../../../shared/src/fixtures/composable-launch.json', import.meta.url),
        'utf8',
      ),
    );
    const noLookup = vi.fn();
    expect(await buildLaunchRequest({}, noLookup, fixture)).toEqual(fixture);
    const minimal = launchRequestSchema.parse({
      repositoryId: 'repo',
      task: 'Task',
      requestId: 'saved',
      expectedDigest: 'a'.repeat(64),
    });
    expect(await buildLaunchRequest({}, noLookup, minimal)).toEqual(minimal);
    expect(noLookup).not.toHaveBeenCalled();
  });
  it('resolves readable repository/setup names and leaves profile defaults to the daemon', async () => {
    const request = await buildLaunchRequest(
      { repo: 'Project', repositorySetup: 'Website', task: 'Debug' },
      lookup,
    );
    expect(request).toMatchObject({
      repositoryId: 'repo',
      repositorySetupId: 'web',
      task: 'Debug',
    });
    expect(request.profileId).toBeUndefined();
    expect(request.intent).toBeUndefined();
  });
  it('switches the complete AI category and explicitly clears selected access/tool packs', async () => {
    const request = await buildLaunchRequest(
      { ai: 'Alternative AI', githubAccess: false, toolPacks: false, overrideConfig: true },
      lookup,
      {
        repositoryId: 'repo',
        task: 'Debug',
        overrides: {
          ai: { main: { providerAccountId: 'old-account', runtime: 'claude', model: 'old-model' } },
          githubAccess: { rules: [] },
          toolPacks: [],
        },
      },
    );
    expect(request.selections).toEqual({ aiId: 'new-ai', githubAccessId: null, toolPackIds: [] });
    expect(request.overrides).toEqual({});
  });
  it('drops old environment sidecar choices on replacement and retains explicit new choices', async () => {
    const saved = { repositoryId: 'repo', task: 'Debug', requiredSidecarIds: ['old-db'] };
    const flags = { environment: 'Other environment', overrideConfig: true };
    const changed = await buildLaunchRequest(flags, lookup, saved);
    expect(changed.selections?.environmentId).toBe('new-env');
    expect(changed).not.toHaveProperty('requiredSidecarIds');
    expect(
      (await buildLaunchRequest({ ...flags, sidecar: ['new-db'] }, lookup, saved))
        .requiredSidecarIds,
    ).toEqual(['new-db']);
    expect(
      (await buildLaunchRequest({ ...flags, sidecars: false }, lookup, saved)).requiredSidecarIds,
    ).toEqual([]);
  });
  it('rejects implicit file precedence and accepts exact full JSON without lookups', async () => {
    await expect(
      buildLaunchRequest({ task: 'Other' }, lookup, { repositoryId: 'repo', task: 'Original' }),
    ).rejects.toThrow('--override-config');
    const noLookup = vi.fn();
    const request = await buildLaunchRequest({}, noLookup, {
      repositoryId: 'repo',
      task: 'Original',
      overrides: { pim: [], repositorySetup: { buildCommand: null } },
    });
    expect(request.overrides).toEqual({ pim: [], repositorySetup: { buildCommand: null } });
    expect(noLookup).not.toHaveBeenCalled();
  });
  it('parses repeated tool pack flags without implicit defaults and never admits a preview', async () => {
    const client = {
      listConfigurations: lookup,
      previewDispatch: vi.fn(async () => null),
      resolveLaunch: vi.fn(async (request: LaunchRequest) => ({
        digest: 'a'.repeat(64),
        ...request,
      })),
      launchPod: vi.fn(),
    };
    const save = vi.fn();
    const program = new Command().exitOverride();
    registerLaunchCommand(program, () => client as unknown as AutopodClient, save);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    await program.parseAsync([
      'node',
      'ap',
      'run',
      '--repo',
      'Project',
      '--task',
      'Debug',
      '--tool-pack',
      'First tools',
      '--tool-pack',
      'Second tools',
      '--preview',
      '--json',
    ]);
    expect(client.resolveLaunch.mock.calls[0]?.[0].selections?.toolPackIds).toEqual(['one', 'two']);
    expect(client.launchPod).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
  });
  it.each([
    ['--fast', true],
    ['--no-fast', false],
    [undefined, undefined],
  ] as const)('previews %s without launching or rewriting defaults', async (flag, expected) => {
    const client = {
      listConfigurations: lookup,
      previewDispatch: vi.fn(async () => null),
      resolveLaunch: vi.fn(async (request: LaunchRequest) => ({
        digest: 'a'.repeat(64),
        profileId: 'profile',
        revisions: [],
        ai: { main: { runtime: 'codex', model: 'gpt-6.2-sol' }, ...request.overrides?.ai },
        execution: { target: 'local' },
        resolvedExecution: { main: { memoryGb: 8 } },
        intent: 'task',
        workflow: { completion: 'approval' },
      })),
      launchPod: vi.fn(),
    };
    const program = new Command().exitOverride();
    registerLaunchCommand(program, () => client as unknown as AutopodClient, vi.fn());
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    await program.parseAsync([
      'node',
      'ap',
      'run',
      '--repo',
      'Project',
      '--task',
      'Preview only',
      ...(flag ? [flag] : []),
      '--preview',
    ]);
    expect(client.resolveLaunch.mock.calls[0]?.[0].overrides?.ai?.mainFastMode).toBe(expected);
    expect(
      log.mock.calls.flat().join('\n').includes('Fast requested (higher provider usage or cost)'),
    ).toBe(expected === true);
    expect(client.launchPod).not.toHaveBeenCalled();
  });

  it.each([
    ['run', 'off', null],
    ['run', '250000', 250000],
    ['start', 'off', null],
    ['start', '250000', 250000],
  ] as const)('sends %s --token-budget %s as %s in the previewed overrides', async (name, value, expected) => {
    const client = {
      listConfigurations: lookup,
      previewDispatch: vi.fn(async () => null),
      resolveLaunch: vi.fn(async (request: LaunchRequest) => ({
        digest: 'a'.repeat(64),
        ...request,
      })),
      launchPod: vi.fn(),
    };
    const program = new Command().exitOverride();
    registerLaunchCommand(program, () => client as unknown as AutopodClient, vi.fn(), { name });
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await program.parseAsync([
      'node',
      'ap',
      name,
      '--repo',
      'Project',
      '--task',
      'Preview only',
      '--token-budget',
      value,
      '--preview',
      '--json',
    ]);
    expect(client.resolveLaunch).toHaveBeenCalledOnce();
    expect(client.resolveLaunch.mock.calls[0]?.[0].overrides?.workflow).toEqual({
      tokenBudget: expected,
    });
    expect(client.launchPod).not.toHaveBeenCalled();
  });
  it.each([
    '0',
    '-5',
    '1.5',
    'none',
    '',
  ])('rejects --token-budget %j before contacting the daemon', async (value) => {
    const getClient = vi.fn();
    const program = new Command().exitOverride().configureOutput({ writeErr: () => {} });
    registerLaunchCommand(program, getClient);
    await expect(
      program.parseAsync(['node', 'ap', 'run', '--repo', 'Project', '--token-budget', value]),
    ).rejects.toThrow('Token budget must be a positive integer or off.');
    expect(getClient).not.toHaveBeenCalled();
  });
  it('rejects removed profile-first syntax before contacting the daemon', async () => {
    const getClient = vi.fn();
    const program = new Command().exitOverride();
    registerLaunchCommand(program, getClient);
    await expect(program.parseAsync(['node', 'ap', 'run', 'old-profile', 'Task'])).rejects.toThrow(
      'Profile-first',
    );
    expect(getClient).not.toHaveBeenCalled();
  });
  it('persists admission before sending and replays the exact request without mutable discovery', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const dir = temporary();
    const file = join(dir, 'input.json');
    writeFileSync(file, JSON.stringify({ repositoryId: 'repo', task: 'Debug' }));
    const resolve = vi.fn(async () => ({ digest: 'a'.repeat(64) }) as EffectiveLaunchConfig);
    let saved = '';
    const save = (request: LaunchRequest) => {
      saved = saveLaunchReceipt(request, dir);
      return saved;
    };
    const launch = vi.fn(async (request: LaunchRequest) => {
      expect(JSON.parse(readFileSync(saved, 'utf8'))).toEqual(request);
      throw new Error('Lost response');
    });
    const client = {
      previewDispatch: vi.fn(async () => null),
      resolveLaunch: resolve,
      launchPod: launch,
      listConfigurations: vi.fn(),
    } as unknown as AutopodClient;
    const first = new Command().exitOverride();
    registerLaunchCommand(first, () => client, save);
    await expect(
      first.parseAsync(['node', 'ap', 'run', '--config', file, '--json']),
    ).rejects.toThrow('Lost response');
    const second = new Command().exitOverride();
    registerLaunchCommand(second, () => client, save);
    await expect(
      second.parseAsync(['node', 'ap', 'run', '--config', saved, '--json']),
    ).rejects.toThrow('Lost response');
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(launch.mock.calls[1]?.[0]).toEqual(launch.mock.calls[0]?.[0]);
    expect(statSync(saved).mode & 0o777).toBe(0o600);
  });
  it('keeps the parent enrollment guard in the exact request sent and saved', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const dir = temporary();
    const request = launchRequestSchema.parse({
      emptyWorkspace: true,
      profileId: 'parent',
      task: 'Delegate',
      requestId: '11111111-1111-4111-8111-111111111111',
      expectedDigest: 'a'.repeat(64),
      requireParentEnrollment: true,
    });
    const file = join(dir, 'input.json');
    writeFileSync(file, JSON.stringify(request));
    const launchPod = vi.fn(async () => ({ id: 'parent' }));
    const resolveLaunch = vi.fn();
    const client = { launchPod, resolveLaunch } as unknown as AutopodClient;
    const save = vi.fn((receipt: LaunchRequest) => saveLaunchReceipt(receipt, dir));
    const program = new Command().exitOverride();
    registerLaunchCommand(program, () => client, save);
    await program.parseAsync(['node', 'ap', 'run', '--config', file, '--json']);
    expect(resolveLaunch).not.toHaveBeenCalled();
    expect(save).toHaveBeenCalledExactlyOnceWith(request);
    expect(launchPod).toHaveBeenCalledExactlyOnceWith(request);
  });
  it('refuses to overwrite a saved request key with a different payload', () => {
    const dir = temporary();
    const request = launchRequestSchema.parse({
      repositoryId: 'repo',
      task: 'Debug',
      requestId: 'fixed',
    });
    saveLaunchReceipt(request, dir);
    expect(() => saveLaunchReceipt({ ...request, task: 'Different' }, dir)).toThrow(
      'different request',
    );
  });
});

describe('equivalent-work launch preflight (#647)', () => {
  const conflict: DispatchPreview = {
    status: 'review_required',
    repository: 'github.com/owner/project',
    baseBranch: 'main',
    conflicts: [
      {
        podId: 'pod-a',
        executionId: 'exec-a',
        status: 'paused',
        evidence: 'dispatch_receipt',
        assessment: {
          classification: 'stale',
          reasons: ['paused (provider_limit); no worker running', 'no source changes'],
        },
      },
    ],
    suggestedActions: [
      'Stop the existing execution if it should not continue: ap kill pod-a',
      'Or launch this request as an intentional rerun: ap run … --rerun-of pod-a --rerun-reason "<why>"',
    ],
  };
  function setup(preview: DispatchPreview | null) {
    const client = {
      listConfigurations: lookup,
      previewDispatch: vi.fn(async () => preview),
      resolveLaunch: vi.fn(async (request: LaunchRequest) => ({
        ...request,
        digest: 'b'.repeat(64),
      })),
      launchPod: vi.fn(async () => ({ id: 'pod-b' })),
    };
    const program = new Command().exitOverride();
    const save = vi.fn(() => 'receipt.json');
    registerLaunchCommand(program, () => client as unknown as AutopodClient, save);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const output = () => [...log.mock.calls, ...error.mock.calls].flat().join('\n');
    return { client, program, save, output };
  }
  const base = ['node', 'ap', 'run', '--repo', 'Project', '--task', 'Implement'];
  afterEach(() => {
    process.exitCode = undefined;
  });

  it('preview reports the conflict, its assessment and the direct fix instead of passing', async () => {
    const { client, program, output } = setup(conflict);
    await program.parseAsync([...base, '--preview', '--json']);
    expect(client.previewDispatch).toHaveBeenCalledOnce();
    expect(client.launchPod).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(2);
    expect(output()).toContain('Equivalent active work requires review');
    expect(output()).toContain('pod-a (paused) — stale: paused (provider_limit)');
    expect(output()).toContain('ap kill pod-a');
    expect(output()).toContain('--rerun-of pod-a');
  });

  it('a fresh launch is refused before admission when review is required', async () => {
    const { client, program, save } = setup(conflict);
    await expect(program.parseAsync([...base, '--json'])).rejects.toThrow(
      /Equivalent active work requires review[\s\S]*--rerun-of pod-a[\s\S]*No pod was created/,
    );
    expect(save).not.toHaveBeenCalled();
    expect(client.launchPod).not.toHaveBeenCalled();
  });

  it('--rerun-of records the intentional rerun on the original launch', async () => {
    const { client, program } = setup({ ...conflict, status: 'authorized', suggestedActions: [] });
    await program.parseAsync([
      ...base,
      '--rerun-of',
      'pod-a',
      '--rerun-reason',
      'Prior pod paused without output',
      '--request-id',
      'relaunch-1',
      '--json',
    ]);
    const expected = {
      requestId: 'relaunch-1',
      work: expect.objectContaining({
        intentionalRerun: {
          ofPodId: 'pod-a',
          reason: 'Prior pod paused without output',
          requestKey: 'relaunch-1',
        },
      }),
    };
    expect(client.previewDispatch).toHaveBeenCalledWith(expect.objectContaining(expected));
    expect(client.launchPod).toHaveBeenCalledWith(expect.objectContaining(expected));
  });

  it('requires both rerun flags', async () => {
    const { program } = setup(null);
    await expect(program.parseAsync([...base, '--rerun-of', 'pod-a'])).rejects.toThrow(
      '--rerun-of and --rerun-reason must be given together.',
    );
  });

  it('tolerates a daemon without the preview route', async () => {
    const { client, program, output } = setup(null);
    await program.parseAsync([...base, '--preview', '--json']);
    expect(process.exitCode).toBeUndefined();
    expect(output()).toContain('Equivalent-work check unavailable');
    expect(client.launchPod).not.toHaveBeenCalled();
    const launch = setup(null);
    await launch.program.parseAsync([...base, '--json']);
    expect(launch.client.launchPod).toHaveBeenCalledOnce();
  });

  it('launches when the check is clear', async () => {
    const { client, program } = setup({
      status: 'clear',
      repository: 'github.com/owner/project',
      baseBranch: 'main',
      conflicts: [],
      suggestedActions: [],
    });
    await program.parseAsync([...base, '--json']);
    expect(client.launchPod).toHaveBeenCalledOnce();
  });
});
