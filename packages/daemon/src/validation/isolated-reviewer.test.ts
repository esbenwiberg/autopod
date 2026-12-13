import { createHash, randomUUID } from 'node:crypto';
import { PassThrough, Readable } from 'node:stream';
import { AutopodError, type Pod } from '@autopod/shared';
import Database from 'better-sqlite3';
import type Dockerode from 'dockerode';
import pino from 'pino';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveLaunchAgentRoute } from '../configuration/agent-route-resolution.js';
import { resolveLaunch } from '../configuration/launch-resolver.js';
import { AzureSandboxApiClient } from '../containers/azure-sandbox-api-client.js';
import { DockerCallTimeoutError } from '../containers/docker-bounds.js';
import { DockerNetworkManager } from '../containers/docker-network-manager.js';
import { SandboxContainerManager } from '../containers/sandbox-container-manager.js';
import { InputBundleStore } from '../inputs/input-bundle-store.js';
import { createPodRepository } from '../pods/pod-repository.js';
import { createProviderAccountStore } from '../provider-accounts/provider-account-store.js';
import {
  createTestConfiguration,
  insertConfigurationTestPod,
} from '../test-utils/configuration-helpers.js';
import { createMockContainerManager, createTestDb } from '../test-utils/mock-helpers.js';
import { referenceImage } from '../test-utils/reference-image-helpers.js';
import { deferred } from '../test-utils/resource-helpers.js';
import { INTEGRATION_TEST_TIMEOUT_MS } from '../test-utils/test-budgets.js';
import { ContainerReviewerUnavailableError } from './container-reviewer-runner.js';
import { IsolatedReviewer, type IsolatedReviewerOptions } from './isolated-reviewer.js';
import { ReviewerBudgetAdmissionError } from './reviewer-budget-admission.js';
import { ReviewerRunRepository } from './reviewer-run-repository.js';

const databases: ReturnType<typeof createTestDb>[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) db.close();
});

async function fixture(
  failover = false,
  advisor = false,
  withImages = false,
  referenceInputs?: IsolatedReviewerOptions['referenceInputs'],
  networkOverride?: IsolatedReviewerOptions['network'],
) {
  const db = createTestDb();
  databases.push(db);
  const { services } = createTestConfiguration(db);
  const accounts = createProviderAccountStore(db);
  for (const id of ['account', 'reviewer', 'alternate'])
    accounts.create({
      id,
      name: id,
      provider: 'anthropic',
      credentials: { provider: 'anthropic', apiKey: `fixture-${id}-secret` },
    });
  services.resolveAgentRoute = async (route) => resolveLaunchAgentRoute(route, accounts);
  const inputs = new InputBundleStore(db);
  const image = referenceImage();
  let inputBundle: import('@autopod/shared').InputBundleRef | undefined;
  if (withImages) {
    const created = inputs.create(
      {
        requestKey: randomUUID(),
        files: [
          {
            path: image.label,
            mediaType: image.mediaType,
            byteLength: image.bytes.length,
            sha256: createHash('sha256').update(image.bytes).digest('hex'),
          },
        ],
      },
      'test-user',
    );
    inputs.put(created.id, 'test-user', 0, image.bytes);
    const { status: _, ...sealed } = inputs.seal(created.id, 'test-user');
    inputBundle = sealed;
    services.assertInputBundle = (ref) => inputs.assert(ref, 'test-user');
  }
  const config = await resolveLaunch(
    {
      repositoryId: 'repo-a',
      task: 'Implement feature',
      ...(inputBundle ? { work: { inputBundle } } : {}),
      overrides: {
        ai: {
          [advisor ? 'advisor' : 'reviewer']: {
            mode: 'independent',
            route: {
              providerAccountId: 'reviewer',
              runtime: 'claude',
              model: 'claude-sonnet-4-6',
              ...(failover
                ? {
                    maxHops: 1,
                    failover: [
                      {
                        providerAccountId: 'alternate',
                        runtime: 'claude',
                        model: 'claude-sonnet-4-6',
                      },
                    ],
                  }
                : {}),
            },
          },
        },
      },
    },
    services,
  );
  insertConfigurationTestPod(db, 'pod');
  let pod: Pod = {
    ...createPodRepository(db).getOrThrow('pod'),
    status: 'running',
    launchConfigDigest: config.digest,
    containerId: 'main-container',
  };
  const manager = createMockContainerManager();
  vi.mocked(manager.spawn).mockImplementation(async (input) => {
    input.onCreated?.('review-container');
    return 'review-container';
  });
  vi.mocked(manager.execStreaming).mockImplementation(async () => ({
    stdout: Readable.from([
      JSON.stringify({
        ...(withImages ? { type: 'result' } : {}),
        result: 'Review complete',
        usage: { input_tokens: 7, output_tokens: 3 },
      }),
    ]),
    stderr: Readable.from([]),
    exitCode: Promise.resolve(0),
    kill: vi.fn(async () => {}),
  }));
  const network = {
    buildNetworkConfig: vi.fn(async () => ({
      networkName: 'isolated-review',
      firewallScript: 'fixture-firewall',
    })),
    removeNetworkForPod: vi.fn(async () => {}),
  };
  const runs = new ReviewerRunRepository(db);
  const assertAllowed = vi.fn(async () => {});
  const options: IsolatedReviewerOptions = {
    runs,
    accounts,
    manager: () => manager,
    image: () => `trusted/reviewer@sha256:${'a'.repeat(64)}`,
    network: networkOverride ?? network,
    logger: pino({ level: 'silent' }),
    readPod: () => pod,
    assertAllowed,
    referenceInputs:
      referenceInputs ??
      ((target, launch) =>
        launch.work.inputBundle
          ? inputs.reviewInputs(launch.work.inputBundle, target.userId)
          : { context: '', images: [] }),
  };
  const service = new IsolatedReviewer(options);
  const selection = advisor ? config.ai.advisor : config.ai.reviewer;
  if (selection?.mode !== 'independent') throw new Error('fixture inference route');
  return {
    db,
    config,
    accounts,
    manager,
    network,
    runs,
    service,
    options,
    restarted: () => new IsolatedReviewer({ ...options, runs: new ReviewerRunRepository(db) }),
    pod: () => pod,
    assertAllowed,
    execute: service.executor(pod, config, selection.route, advisor ? 'advisor' : 'review'),
    setPod: (patch: Partial<Pod>) => {
      pod = { ...pod, ...patch };
    },
  };
}

describe('reviewer network evidence', () => {
  // Real bounded Docker adapter + reviewer ledger, no Docker socket or DNS.
  async function bridgeFixture() {
    const absent = Object.assign(new Error('no such network'), { statusCode: 404 });
    let exists = false;
    const remove = vi.fn(async () => {
      if (!exists) throw absent;
      exists = false;
    });
    const docker = {
      getNetwork: vi.fn((_name: string) => ({
        inspect: async () => {
          throw absent;
        },
        remove,
      })),
      listNetworks: vi.fn(async () => []),
      createNetwork: vi.fn(async () => {
        exists = true;
        return { id: 'bridge' };
      }),
    };
    const network = new DockerNetworkManager({
      docker: docker as unknown as Dockerode,
      logger: pino({ level: 'silent' }),
    });
    vi.spyOn(network, 'generateFirewallScript').mockResolvedValue('');
    const f = await fixture(false, false, false, undefined, network);
    return { ...f, docker, remove, exists: () => exists };
  }

  it.each([
    false,
    true,
  ])('keeps definitive Docker subnet refusal (exact cleanup fails: %s)', async (cleanupFails) => {
    const f = await bridgeFixture();
    if (cleanupFails) f.remove.mockRejectedValueOnce(new Error('cleanup transport lost'));
    f.docker.createNetwork.mockRejectedValue(
      Object.assign(new Error('all predefined address pools have been fully subnetted'), {
        statusCode: 400,
        json: { message: 'all predefined address pools have been fully subnetted' },
      }),
    );
    const error = await f.execute({ prompt: 'Review', timeout: 5000 }).catch((e) => e);
    expect(f.docker.createNetwork).toHaveBeenCalledTimes(2);
    expect(f.remove).toHaveBeenCalledOnce();
    expect(f.manager.spawn).not.toHaveBeenCalled();
    const diagnostic = {
      stage: 'network setup',
      allocation: 'not_attempted_proven',
      modelDispatch: 'not_attempted_proven',
      cause: { code: 'HOST_NETWORK_CAPACITY', statusCode: 503 },
    };
    expect(error).toMatchObject({
      code: cleanupFails ? 'REVIEWER_CLEANUP_UNCONFIRMED' : 'HOST_NETWORK_CAPACITY',
      operationDiagnostic: diagnostic,
    });
    expect(f.runs.list('pod')).toMatchObject([
      {
        state: 'failed',
        cleanup: cleanupFails ? 'uncertain' : 'clean',
        operationDiagnostic: diagnostic,
        containerId: null,
        inputTokens: null,
        outputTokens: null,
      },
    ]);
    expect(f.manager.execStreaming).not.toHaveBeenCalled();
  });

  it('does not equate an inner timeout and early restart 404 with quiescence', async () => {
    const f = await bridgeFixture();
    const gate = deferred();
    const create = f.docker.createNetwork.getMockImplementation()!;
    f.docker.createNetwork.mockImplementation(async () => {
      await gate.promise;
      return create();
    });
    try {
      vi.stubEnv('AUTOPOD_DOCKER_CALL_TIMEOUT_MS', '30');
      await expect(f.execute({ prompt: 'Review', timeout: 5000 })).rejects.toMatchObject({
        code: 'REVIEWER_CLEANUP_UNCONFIRMED',
      });
      const reopened = new Database(f.db.serialize());
      databases.push(reopened);
      const restartedRuns = new ReviewerRunRepository(reopened);
      const restarted = new IsolatedReviewer({ ...f.options, runs: restartedRuns });
      await restarted.recover();
      expect(restartedRuns.retryBlocker('pod')).toBeTruthy();
      gate.resolve();
      await vi.waitFor(() => expect(f.exists()).toBe(true));
      await restarted.recover();
      // No callback can prove this timed-out Docker request settled.
      expect(restartedRuns.retryBlocker('pod')).toBeTruthy();
      expect(f.docker.createNetwork).toHaveBeenCalledOnce();
      expect(f.manager.spawn).not.toHaveBeenCalled();
    } finally {
      gate.resolve();
      vi.unstubAllEnvs();
    }
  });

  it('never promotes missing legacy bridge evidence to proven absence', async () => {
    const f = await bridgeFixture();
    f.remove.mockRejectedValueOnce(new Error('cleanup unavailable'));
    await expect(f.execute({ prompt: 'Review', timeout: 5000 })).rejects.toMatchObject({
      code: 'REVIEWER_CLEANUP_UNCONFIRMED',
    });
    const [run] = f.runs.list('pod');
    if (!run) throw new Error('missing run');
    f.db
      .prepare('UPDATE isolated_reviewer_runs SET bridge_create_state=NULL WHERE id=?')
      .run(run.id);
    await f.restarted().recover();
    expect(f.runs.get('pod', run.id)?.cleanup).toBe('uncertain');
  });

  it('does not certify a capacity-like error without Docker refusal evidence', async () => {
    const f = await bridgeFixture();
    f.docker.createNetwork.mockRejectedValue(
      Object.assign(new Error('all predefined address pools have been fully subnetted'), {
        statusCode: 503,
      }),
    );
    await expect(f.execute({ prompt: 'Review', timeout: 5000 })).rejects.toMatchObject({
      code: 'REVIEWER_CLEANUP_UNCONFIRMED',
    });
    await f.restarted().recover();
    expect(f.execute.retryBlocker?.()).toBeTruthy();
    expect(f.manager.spawn).not.toHaveBeenCalled();
  });

  it.each([
    false,
    true,
  ])('holds an outstanding create across 404 and removes its late bridge (early reconcile: %s)', async (earlyReconcile) => {
    const f = await bridgeFixture();
    const gate = deferred();
    const create = f.docker.createNetwork.getMockImplementation()!;
    f.docker.createNetwork.mockImplementation(async () => {
      await gate.promise;
      return create();
    });
    const error = await f.execute({ prompt: 'Review', timeout: 150 }).catch((e) => e);
    expect(error).toMatchObject({ code: 'REVIEWER_CLEANUP_UNCONFIRMED' });
    const [run] = f.runs.list('pod');
    expect(run).toMatchObject({ state: 'failed', cleanup: 'uncertain', containerId: null });
    expect(f.docker.createNetwork).toHaveBeenCalledOnce();
    expect(f.remove).toHaveBeenCalledOnce();
    expect(f.execute.retryBlocker?.()).toBeTruthy();
    if (earlyReconcile && run) {
      await f.restarted().recover();
      expect.soft(f.execute.retryBlocker?.()).toBeTruthy();
      const disposition = await f.service
        .reconcile('pod', run.id, 'operator', 'fixture only')
        .catch(() => undefined);
      expect.soft(disposition?.cleanup).not.toBe('clean');
      expect.soft(f.execute.retryBlocker?.()).toBeTruthy();
    }
    const removesBeforeCreate = f.remove.mock.calls.length;
    gate.resolve();
    await vi.waitFor(() => expect(f.remove).toHaveBeenCalledTimes(removesBeforeCreate + 1));
    expect(f.exists()).toBe(false);
    if (!run) throw new Error('missing run');
    const closed = await f.restarted().reconcile('pod', run.id, 'operator', 'exact cleanup');
    expect(closed).toMatchObject({
      cleanup: 'clean',
      state: 'failed',
      inputTokens: null,
      outputTokens: null,
    });
    expect(f.docker.getNetwork.mock.calls.every(([name]) => name === `autopod-${run?.id}`)).toBe(
      true,
    );
    expect(f.manager.spawn).not.toHaveBeenCalled();
  });
});

describe('isolated reviewer execution', () => {
  it('runs one packet-only review after parent exit with a current qualification claim', async () => {
    const f = await fixture();
    f.setPod({ status: 'complete', containerId: null });
    const assertCurrent = vi.fn();
    const digest = 'sha256:' + 'a'.repeat(64);
    const execute = f.service.parentQualification(f.pod(), f.config, digest, assertCurrent);
    await expect(f.execute({ prompt: 'ordinary review', timeout: 5000 })).rejects.toThrow(/owns/);
    await expect(execute({ prompt: 'exact integration', timeout: 5000 })).resolves.toMatchObject({
      stdout: 'Review complete',
    });
    expect(f.manager.spawn).toHaveBeenCalledOnce();
    expect(vi.mocked(f.manager.spawn).mock.calls[0]?.[0].volumes).toEqual([]);
    expect(f.manager.kill).toHaveBeenCalledExactlyOnceWith('review-container');
    expect(f.runs.list('pod')[0]).toMatchObject({ state: 'completed', cleanup: 'clean' });
    expect(assertCurrent.mock.calls.length).toBeGreaterThan(2);
    await expect(execute({ prompt: 'exact integration', timeout: 5000 })).rejects.toThrow(
      /refused/,
    );
    expect(f.manager.spawn).toHaveBeenCalledOnce();
    const reopened = f.service.parentQualification(f.pod(), f.config, digest, assertCurrent);
    await expect(reopened({ prompt: 'exact integration', timeout: 5000 })).rejects.toThrow(
      /already reserved/,
    );
    expect(f.manager.spawn).toHaveBeenCalledOnce();
  });

  it('rejects failover and stops before reviewer CLI launch on a revoked qualification', async () => {
    const alternate = await fixture(true);
    expect(() =>
      alternate.service.parentQualification(
        alternate.pod(),
        alternate.config,
        'sha256:' + 'b'.repeat(64),
        () => {},
      ),
    ).toThrow(/fixed reviewer route/);
    const f = await fixture();
    f.setPod({ status: 'complete', containerId: null });
    let current = true;
    vi.mocked(f.manager.spawn).mockImplementationOnce(async (input) => {
      input.onCreated?.('review-container');
      current = false;
      return 'review-container';
    });
    const execute = f.service.parentQualification(
      f.pod(),
      f.config,
      'sha256:' + 'c'.repeat(64),
      () => {
        if (!current) throw new Error('qualification revoked');
      },
    );
    await expect(execute({ prompt: 'exact integration', timeout: 5000 })).rejects.toThrow(
      'qualification revoked',
    );
    expect(f.manager.execStreaming).not.toHaveBeenCalled();
    expect(f.manager.kill).toHaveBeenCalledExactlyOnceWith('review-container');
  });
  it('bounds appended reference context before inference and binds the frozen packet identity', async () => {
    let context = 'first reference';
    const f = await fixture(false, false, true, () => ({ context, images: [] }));
    const prepare = f.execute.prepare;
    if (!prepare) throw new Error('Missing packet preparation');
    const first = await prepare({ prompt: 'Review', timeout: 5000 });
    const same = await prepare({ prompt: 'Review', timeout: 5000 });
    expect(first.inputHash).toBe(same.inputHash);
    context = 'changed reference';
    expect((await prepare({ prompt: 'Review', timeout: 5000 })).inputHash).not.toBe(
      first.inputHash,
    );
    context = 'é'.repeat(500_000);
    await expect(prepare({ prompt: 'Review', timeout: 5000 })).rejects.toThrow(/bounds/);
    expect(f.manager.spawn).not.toHaveBeenCalled();
    expect(f.runs.list('pod')).toEqual([]);
    await first.execute();
    const prompt = vi
      .mocked(f.manager.writeFile)
      .mock.calls.find(([, path]) => path.endsWith('.prompt'))?.[2];
    expect(String(prompt)).toContain('first reference');
    expect(String(prompt)).not.toContain('changed reference');
  });
  it('freezes supplied observations and prompt before awaiting asynchronous HTML reference preparation', async () => {
    const ready = deferred<{ context: string; images: ReturnType<typeof referenceImage>[] }>();
    const f = await fixture(false, false, true, () => ready.promise);
    const observation = referenceImage({ role: 'observation' });
    const request = { prompt: 'Original task', timeout: 5000, images: [observation] };
    const work = f.execute(request);
    observation.bytes.fill(0);
    request.prompt = 'Mutated request';
    ready.resolve({ context: 'Prepared reference', images: [referenceImage()] });
    await work;
    const write = vi
      .mocked(f.manager.writeFile)
      .mock.calls.find(([, path]) => path.endsWith('.prompt'));
    const payload = JSON.parse(String(write?.[2]));
    expect(
      payload.message.content.filter((block: { type: string }) => block.type === 'image')[1].source
        .data,
    ).toBe(referenceImage().bytes.toString('base64'));
    expect(payload.message.content[0].text).toContain('Original task');
    expect(payload.message.content[0].text).not.toContain('Mutated request');
  });
  it('keeps reference preparation inside the review deadline without starting inference', async () => {
    const f = await fixture(false, false, true, () => new Promise(() => {}));
    await expect(f.execute({ prompt: 'Review', timeout: 5 })).rejects.toThrow(/abort|timeout/i);
    expect(f.manager.spawn).not.toHaveBeenCalled();
    expect(f.runs.list('pod')).toEqual([]);
  });
  it('attaches authoritative originals without mounting worker state and retains hash-only evidence', async () => {
    const f = await fixture(false, false, true);
    await f.execute({ prompt: 'Review this task', timeout: 5000 });
    expect(vi.mocked(f.manager.spawn).mock.calls[0]?.[0].volumes).toEqual([]);
    expect(vi.mocked(f.manager.readFile).mock.calls.every(([id]) => id !== 'main-container')).toBe(
      true,
    );
    const write = vi
      .mocked(f.manager.writeFile)
      .mock.calls.find(([, path]) => path.endsWith('.prompt'));
    const payload = JSON.parse(String(write?.[2]));
    expect(payload.message.content[1].source.data).toBe(referenceImage().bytes.toString('base64'));
    const evidence = f.runs.list('pod')[0]?.inputEvidence;
    expect(evidence?.images[0]).toMatchObject({
      role: 'reference',
      mediaType: 'image/png',
      byteLength: referenceImage().bytes.length,
    });
    expect(JSON.stringify(evidence)).not.toContain('wireframe.png');
    expect(JSON.stringify(evidence)).not.toContain(referenceImage().bytes.toString('base64'));
    expect(f.runs.list('pod')[0]?.state).toBe('completed');
  });
  it('prepares writable private runtime homes before root-owned credential injection', async () => {
    const f = await fixture();
    await f.execute({ prompt: 'Review', timeout: 5000 });
    expect(f.manager.execInContainer).toHaveBeenCalledWith(
      'review-container',
      [
        'sh',
        '-c',
        'umask 077; for dir do mkdir -p -- "$dir" && test -w "$dir" || exit 1; done',
        'reviewer-home',
        '/home/autopod/.claude',
        '/home/autopod/.codex',
      ],
      { timeout: expect.any(Number) },
    );
    expect(vi.mocked(f.manager.execInContainer).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(f.manager.writeFile).mock.invocationCallOrder[0] ?? 0,
    );
  });

  it('cleans up an unwritable runtime home without injecting credentials or dispatching', async () => {
    const f = await fixture();
    vi.mocked(f.manager.execInContainer).mockResolvedValueOnce({
      stdout: '',
      stderr: 'Permission denied',
      exitCode: 1,
    });
    await expect(f.execute({ prompt: 'Review', timeout: 5000 })).rejects.toThrow(
      'Cannot prepare isolated reviewer runtime home',
    );
    expect(f.manager.writeFile).not.toHaveBeenCalled();
    expect(f.manager.execStreaming).not.toHaveBeenCalled();
    expect(f.manager.kill).toHaveBeenCalledWith('review-container');
    expect(f.db.prepare('SELECT state,cleanup FROM isolated_reviewer_runs').get()).toEqual({
      state: 'failed',
      cleanup: 'clean',
    });
  });

  function providerFailure(f: Awaited<ReturnType<typeof fixture>>, usage?: Record<string, number>) {
    vi.mocked(f.manager.execStreaming).mockImplementationOnce(async () => ({
      stdout: Readable.from([JSON.stringify({ result: 'Service unavailable', usage })]),
      stderr: Readable.from([]),
      exitCode: Promise.resolve(1),
      kill: vi.fn(async () => {}),
    }));
  }

  it('records both measured attempts and switches only to the frozen alternate account after cleanup', async () => {
    const f = await fixture(true);
    providerFailure(f, { input_tokens: 2, output_tokens: 0 });
    await expect(f.execute({ prompt: 'Review', timeout: 5000 })).resolves.toMatchObject({
      stdout: 'Review complete',
    });
    const rows = f.db
      .prepare(
        'SELECT request_id,ordinal,account_id,state,cleanup,input_tokens,output_tokens,failure_kind FROM isolated_reviewer_runs ORDER BY ordinal',
      )
      .all();
    expect(rows).toEqual([
      {
        request_id: expect.any(String),
        ordinal: 0,
        account_id: 'reviewer',
        state: 'failed',
        cleanup: 'clean',
        input_tokens: 2,
        output_tokens: 0,
        failure_kind: 'provider-unavailable',
      },
      {
        request_id: expect.any(String),
        ordinal: 1,
        account_id: 'alternate',
        state: 'completed',
        cleanup: 'clean',
        input_tokens: 7,
        output_tokens: 3,
        failure_kind: null,
      },
    ]);
    expect(new Set(rows.map((row) => (row as { request_id: string }).request_id)).size).toBe(1);
    const dispatches = vi.mocked(f.manager.execStreaming).mock.invocationCallOrder;
    expect(vi.mocked(f.manager.kill).mock.invocationCallOrder[0]).toBeLessThan(dispatches[1]!);
    expect(JSON.stringify(vi.mocked(f.manager.writeFile).mock.calls)).not.toContain(
      'fixture-account-secret',
    );
    expect(JSON.stringify(vi.mocked(f.manager.writeFile).mock.calls)).toContain(
      'fixture-alternate-secret',
    );
  });

  it('keeps independent Advisor failover isolated and records its actual route and shared spend', async () => {
    const f = await fixture(true, true);
    const before = structuredClone(f.config.ai);
    providerFailure(f, { input_tokens: 2, output_tokens: 0 });
    await expect(f.execute({ prompt: 'Consult Advisor', timeout: 5000 })).resolves.toMatchObject({
      stdout: 'Review complete',
      model: 'claude-sonnet-4-6',
    });
    expect(f.config.ai).toEqual(before);
    expect(
      f.db.prepare('SELECT account_id FROM isolated_reviewer_runs ORDER BY ordinal').all(),
    ).toEqual([{ account_id: 'reviewer' }, { account_id: 'alternate' }]);
    f.config.workflow.reviewerTokenBudget = 12;
    await expect(f.execute({ prompt: 'Consult again', timeout: 5000 })).rejects.toMatchObject({
      code: 'REVIEWER_BUDGET_EXHAUSTED',
    });
  });

  it('allows timeout-rerouted Advisor consultation while awaiting human input, with Advisor evidence', async () => {
    const f = await fixture(false, true);
    f.setPod({ status: 'awaiting_input' });
    await expect(
      f.execute({ prompt: 'Human timeout consultation', timeout: 5000 }),
    ).resolves.toMatchObject({ stdout: 'Review complete' });
    expect(f.runs.list('pod')[0]?.id).toMatch(/^advisor-/);
    f.setPod({ status: 'paused' });
    await expect(f.execute({ prompt: 'Superseded', timeout: 5000 })).rejects.toMatchObject({
      code: 'REVIEWER_SUPERSEDED',
    });
  });

  it('blocks independent Advisor retries and failover when usage is unknown', async () => {
    const f = await fixture(true, true);
    providerFailure(f);
    await expect(f.execute({ prompt: 'Consult', timeout: 5000 })).rejects.toThrow();
    expect(f.manager.spawn).toHaveBeenCalledTimes(1);
    await expect(f.execute({ prompt: 'Retry', timeout: 5000 })).rejects.toMatchObject({
      code: 'REVIEWER_RECONCILIATION_REQUIRED',
    });
    expect(f.manager.spawn).toHaveBeenCalledTimes(1);
  });

  it.each([
    undefined,
    { input_tokens: 2 },
    { output_tokens: 1 },
  ])('does not fail over with incomplete usage %j', async (usage) => {
    const f = await fixture(true);
    providerFailure(f, usage);
    await expect(f.execute({ prompt: 'Review', timeout: 5000 })).rejects.toThrow(
      'Service unavailable',
    );
    expect(f.manager.spawn).toHaveBeenCalledOnce();
    expect(f.db.prepare('SELECT state FROM isolated_reviewer_runs').get()).toEqual({
      state: 'uncertain',
    });
  });

  it('retains the write-once local allocation proof without settling unknown spend', async () => {
    const f = await fixture();
    const cid = 'a'.repeat(64);
    vi.mocked(f.manager.spawn).mockImplementation(async (cfg) => {
      expect(cfg.resourceIdentity).toBe(cfg.podId);
      cfg.onCreated?.(cid);
      cfg.onReviewerDockerBinding?.('engine', cid);
      return cid;
    });
    providerFailure(f);
    await expect(f.execute({ prompt: 'Review', timeout: 5000 })).rejects.toThrow(
      'Service unavailable',
    );
    const [run] = f.runs.list('pod');
    expect(run).toMatchObject({
      state: 'uncertain',
      cleanup: 'clean',
      inputTokens: null,
      outputTokens: null,
      usageBasis: null,
      requiresReconciliation: true,
    });
    expect(
      f.db.prepare('SELECT docker_resource_key FROM isolated_reviewer_runs').pluck().get(),
    ).toBe(JSON.stringify(['docker', 'engine', cid]));
    if (!run) throw new Error('Missing reviewer run');
    expect(() => f.runs.bindDocker(run.id, cid, 'other')).toThrow(/no longer owns/);
    for (const sql of [
      'UPDATE isolated_reviewer_runs SET container_id=NULL',
      'DELETE FROM isolated_reviewer_runs',
      'INSERT OR REPLACE INTO isolated_reviewer_runs SELECT * FROM isolated_reviewer_runs',
    ])
      expect(() => f.db.prepare(sql).run()).toThrow(/immutable/);
  });

  it('does not fail over when cleanup is unconfirmed', async () => {
    const f = await fixture(true);
    providerFailure(f, { input_tokens: 0, output_tokens: 0 });
    vi.mocked(f.manager.kill).mockRejectedValueOnce(new Error('transport lost'));
    await expect(f.execute({ prompt: 'Review', timeout: 5000 })).rejects.toThrow('cleanup');
    expect(f.manager.spawn).toHaveBeenCalledOnce();
  });

  it('keeps charged prior usage when an alternate is refused before reservation', async () => {
    const f = await fixture(true);
    f.config.workflow.reviewerTokenBudget = 2;
    providerFailure(f, { input_tokens: 2, output_tokens: 0 });
    const refusal: unknown = await f
      .execute({ prompt: 'Review', timeout: 5000 })
      .catch((error) => error);
    if (!(refusal instanceof ReviewerBudgetAdmissionError) || !refusal.reservation)
      throw new Error('Expected typed reservation refusal');
    expect(refusal).toMatchObject({
      code: 'REVIEWER_BUDGET_EXHAUSTED',
      statusCode: 409,
      scope: 'reviewer',
      limit: 2,
      recordedTokens: 2,
      reservation: { requestId: expect.any(String), ordinal: 1 },
    });
    expect(f.manager.spawn).toHaveBeenCalledOnce();
    expect(f.manager.execStreaming).toHaveBeenCalledOnce();
    expect(
      f.db
        .prepare(
          'SELECT request_id, ordinal, input_tokens, output_tokens, cleanup FROM isolated_reviewer_runs',
        )
        .all(),
    ).toEqual([
      {
        request_id: refusal.reservation.requestId,
        ordinal: 0,
        input_tokens: 2,
        output_tokens: 0,
        cleanup: 'clean',
      },
    ]);
  });

  it('uses only the selected reviewer account in a disposable container and records measured usage', async () => {
    const f = await fixture();
    const response = await f.execute({ prompt: 'Frozen diff and review context', timeout: 5000 });
    expect(response).toMatchObject({
      stdout: 'Review complete',
      tokenUsage: { inputTokens: 7, outputTokens: 3 },
    });
    const spawn = vi.mocked(f.manager.spawn).mock.calls[0]?.[0];
    expect(spawn).toMatchObject({
      env: {},
      volumes: [],
      ports: [],
      exposeHostGateway: false,
      networkPolicyMode: 'restricted',
    });
    const files = vi.mocked(f.manager.writeFile).mock.calls;
    expect(files.every(([container]) => container === 'review-container')).toBe(true);
    expect(JSON.stringify(files)).toContain('fixture-reviewer-secret');
    expect(JSON.stringify(files)).not.toContain('fixture-account-secret');
    expect(JSON.stringify(files)).not.toContain('main-container');
    expect(f.manager.kill).toHaveBeenCalledWith('review-container');
    expect(f.network.removeNetworkForPod).toHaveBeenCalled();
    expect(
      f.db
        .prepare(
          'SELECT state,cleanup,input_tokens,output_tokens,account_id FROM isolated_reviewer_runs',
        )
        .get(),
    ).toEqual({
      state: 'completed',
      cleanup: 'clean',
      input_tokens: 7,
      output_tokens: 3,
      account_id: 'reviewer',
    });
  });

  it('rechecks account revocation after provisioning and before inference', async () => {
    const f = await fixture();
    vi.mocked(f.manager.spawn).mockImplementation(async (input) => {
      input.onCreated?.('review-container');
      f.accounts.updateCredentials('reviewer', null);
      return 'review-container';
    });
    await expect(f.execute({ prompt: 'Review', timeout: 5000 })).rejects.toThrow(
      'not authenticated',
    );
    expect(f.manager.execStreaming).not.toHaveBeenCalled();
    expect(f.manager.kill).toHaveBeenCalledWith('review-container');
  });

  it('fences cancellation while preparing without dispatch or touching the main container', async () => {
    const f = await fixture();
    vi.mocked(f.manager.writeFile).mockImplementation(async () => {
      f.setPod({ status: 'killing' });
    });
    await expect(f.execute({ prompt: 'Review', timeout: 5000 })).rejects.toThrow('no longer owns');
    expect(f.manager.execStreaming).not.toHaveBeenCalled();
    expect(f.manager.kill).not.toHaveBeenCalledWith('main-container');
  });

  it('does not rerun an unmetered reviewer or infer zero usage from a successful response', async () => {
    const f = await fixture();
    vi.mocked(f.manager.execStreaming).mockImplementation(async () => ({
      stdout: Readable.from(['{"result":"Review"}']),
      stderr: Readable.from([]),
      exitCode: Promise.resolve(0),
      kill: vi.fn(async () => {}),
    }));
    await f.execute({ prompt: 'Review', timeout: 5000 });
    await expect(f.execute({ prompt: 'Retry review', timeout: 5000 })).rejects.toThrow(
      'reconciliation',
    );
    expect(f.manager.spawn).toHaveBeenCalledOnce();
    expect(f.db.prepare('SELECT state,cleanup FROM isolated_reviewer_runs').get()).toEqual({
      state: 'uncertain',
      cleanup: 'clean',
    });
  });

  it('refuses another invocation once the reviewer sub-budget is spent', async () => {
    const f = await fixture(true);
    f.config.workflow.reviewerTokenBudget = 10;
    await f.execute({ prompt: 'Review', timeout: 5000 });
    const before = f.runs.list('pod');
    await expect(f.execute({ prompt: 'Second review', timeout: 5000 })).rejects.toMatchObject({
      code: 'REVIEWER_BUDGET_EXHAUSTED',
      statusCode: 409,
      scope: 'reviewer',
      limit: 10,
      recordedTokens: 10,
      reservation: { requestId: expect.any(String), ordinal: 0 },
    });
    expect(f.manager.spawn).toHaveBeenCalledOnce();
    expect(f.manager.execStreaming).toHaveBeenCalledOnce();
    expect(f.runs.list('pod')).toEqual(before);
  });

  it.each([
    'preflight',
    'lost-create',
    'readiness',
  ])('retains the provider create boundary on a %s refusal', async (failure) => {
    const f = await fixture();
    f.config.execution.target = 'sandbox';
    Object.assign(f.manager, { supportsSandboxCreateBoundary: true });
    vi.mocked(f.manager.spawn).mockImplementationOnce(async (config) => {
      if (failure !== 'preflight') config.beforeSandboxCreate?.();
      if (failure === 'readiness') config.onCreated?.('exact-reviewer');
      throw new AutopodError('Azure refused', 'AZURE_SANDBOX_TRANSIENT_FORBIDDEN', 403);
    });
    await expect(f.execute({ prompt: 'Review', timeout: 5000 })).rejects.toThrow();
    expect(f.runs.list('pod')[0]).toMatchObject({
      allocationAttempted: failure !== 'preflight',
      cleanup: failure === 'lost-create' ? 'uncertain' : 'clean',
      operationDiagnostic: { modelDispatch: 'not_attempted_proven' },
    });
    if (failure === 'readiness')
      expect(f.manager.kill).toHaveBeenCalledExactlyOnceWith('exact-reviewer');
    else expect(f.manager.kill).not.toHaveBeenCalled();
    expect(f.manager.execStreaming).not.toHaveBeenCalled();
  });

  it.each([
    'before-send',
    'awaiting-id',
    'readiness',
  ] as const)('a deadline during %s fences late sends and never replays exact cleanup', async (phase) => {
    const f = await fixture();
    f.config.execution.target = 'sandbox';
    Object.assign(f.manager, { supportsSandboxCreateBoundary: true });
    const gate = deferred();
    const entered = deferred();
    const settled = deferred();
    const send = vi.fn();
    vi.mocked(f.manager.spawn).mockImplementationOnce(async (config) => {
      try {
        entered.resolve();
        if (phase === 'before-send') await gate.promise;
        config.beforeSandboxCreate?.();
        send();
        if (phase === 'awaiting-id') await gate.promise;
        config.onCreated?.('exact-reviewer');
        if (phase === 'readiness') await gate.promise;
        return 'exact-reviewer';
      } finally {
        settled.resolve();
      }
    });
    vi.useFakeTimers();
    try {
      const outcome = f.execute({ prompt: 'Review', timeout: 5000 }).catch((e) => e);
      await entered.promise;
      await vi.advanceTimersByTimeAsync(5001);
      expect(await outcome).toBeInstanceOf(Error);
      const [run] = f.runs.list('pod');
      if (!run) throw new Error('missing run');
      expect(run).toMatchObject({
        allocationAttempted: phase !== 'before-send',
        containerId: phase === 'readiness' ? 'exact-reviewer' : null,
        cleanup: phase === 'awaiting-id' ? 'uncertain' : 'clean',
      });
      gate.resolve();
      await settled.promise;
      await vi.advanceTimersByTimeAsync(0);
      expect(send).toHaveBeenCalledTimes(phase === 'before-send' ? 0 : 1);
      if (phase === 'awaiting-id') {
        expect(f.manager.kill).not.toHaveBeenCalled();
        expect(f.runs.get('pod', run.id)).toMatchObject({
          containerId: 'exact-reviewer',
          cleanup: 'uncertain',
        });
        await f.service.reconcile('pod', run.id, 'operator', 'Clean exact returned resource');
      }
      expect(f.runs.get('pod', run.id)?.cleanup).toBe('clean');
      if (phase === 'before-send') expect(f.manager.kill).not.toHaveBeenCalled();
      else expect(f.manager.kill).toHaveBeenCalledExactlyOnceWith('exact-reviewer');
      expect(f.manager.execStreaming).not.toHaveBeenCalled();
    } finally {
      gate.resolve();
      vi.useRealTimers();
    }
  });

  it('preserves the first allocation failure through masking, restart and unsupported reconcile', async () => {
    const f = await fixture();
    f.config.execution.target = 'sandbox';
    vi.mocked(f.manager.spawn).mockRejectedValueOnce(
      new AutopodError(
        'transport pending: https://provider.example/?token=do-not-store',
        'AZURE_SANDBOX_HTTP_ERROR',
        403,
      ),
    );
    const inspect = await f
      .execute({ prompt: 'Review', timeout: 5000 })
      .catch((error: unknown) => error);
    const evidence = {
      operation: 'reviewer_allocate',
      version: 1,
      reviewerRunId: expect.any(String),
      stage: 'sandbox allocation',
      allocation: 'attempted',
      modelDispatch: 'not_attempted_proven',
      cause: { code: 'AZURE_SANDBOX_HTTP_ERROR', statusCode: 403 },
    };
    expect(inspect).toMatchObject({
      code: 'REVIEWER_CLEANUP_UNCONFIRMED',
      operationDiagnostic: evidence,
    });
    const reopened = new Database(f.db.serialize());
    databases.push(reopened);
    const runs = new ReviewerRunRepository(reopened);
    const service = new IsolatedReviewer({ ...f.options, runs });
    const [run] = runs.list('pod');
    if (!run) throw new Error('Expected reviewer receipt');
    expect(run).toMatchObject({
      allocationAttempted: true,
      containerId: null,
      cleanup: 'uncertain',
      state: 'failed',
      inputTokens: null,
      outputTokens: null,
      operationDiagnostic: { ...evidence, reviewerRunId: run.id },
    });
    expect(JSON.stringify(run)).not.toContain('do-not-store');
    await service.recover();
    await expect(
      service.reconcile('pod', run.id, 'operator', 'No evidence available'),
    ).rejects.toMatchObject({ code: 'REVIEWER_CLEANUP_UNCONFIRMED' });
    const next = service.executor(f.pod(), f.config, f.config.ai.main, 'review');
    await expect(next({ prompt: 'Do not replay', timeout: 5000 })).rejects.toMatchObject({
      code: 'REVIEWER_RECONCILIATION_REQUIRED',
    });
    expect(runs.get('pod', run.id)).toMatchObject({
      cleanup: 'uncertain',
      operationDiagnostic: run.operationDiagnostic,
    });
    expect(f.manager.kill).not.toHaveBeenCalled();
    expect(f.manager.spawn).toHaveBeenCalledOnce();
    expect(f.manager.execStreaming).not.toHaveBeenCalled();
  });

  it.each([
    null,
    0,
    1,
  ])('does not infer absence on restart from no resource ID (allocation intent %s)', async (intent) => {
    const f = await fixture();
    f.config.execution.target = 'sandbox';
    const id = 'review-crash';
    f.runs.reserve(id, f.pod(), f.config, f.config.ai.main);
    if (intent === 1) f.runs.beginAllocation(id);
    if (intent === null)
      f.db
        .prepare('UPDATE isolated_reviewer_runs SET allocation_attempted=NULL WHERE id=?')
        .run(id);
    const reopened = new Database(f.db.serialize());
    databases.push(reopened);
    const runs = new ReviewerRunRepository(reopened);
    await new IsolatedReviewer({ ...f.options, runs }).recover();
    expect(runs.get('pod', id)).toMatchObject({
      cleanup: intent === 0 ? 'clean' : 'uncertain',
      containerId: null,
      state: 'failed',
      inputTokens: null,
      outputTokens: null,
    });
    expect(f.manager.spawn).not.toHaveBeenCalled();
    expect(f.manager.kill).not.toHaveBeenCalled();
  });

  it('retains a safe typed cause for measured reviewer cleanup', async () => {
    const f = await fixture();
    f.config.execution.target = 'sandbox';
    vi.mocked(f.manager.kill).mockRejectedValueOnce(
      new AutopodError('private provider response', 'AZURE_SANDBOX_HTTP_ERROR', 503),
    );
    await expect(f.execute({ prompt: 'Review', timeout: 5000 })).rejects.toMatchObject({
      code: 'REVIEWER_CLEANUP_UNCONFIRMED',
    });
    const [run] = f.runs.list('pod');
    expect(run).toMatchObject({
      state: 'completed',
      cleanup: 'uncertain',
      inputTokens: 7,
      outputTokens: 3,
      operationDiagnostic: {
        reviewerRunId: run?.id,
        stage: 'cleanup',
        cause: { code: 'AZURE_SANDBOX_HTTP_ERROR', statusCode: 503 },
      },
    });
    expect(JSON.stringify(run)).not.toContain('private provider response');
  });

  it('retains a safe Docker reviewer bridge removal timeout diagnostic', async () => {
    const f = await fixture();
    f.config.execution.target = 'local';
    f.network.removeNetworkForPod.mockRejectedValueOnce(
      new DockerCallTimeoutError('network.remove', 15_000),
    );
    await expect(f.execute({ prompt: 'Review', timeout: 5000 })).rejects.toMatchObject({
      code: 'REVIEWER_CLEANUP_UNCONFIRMED',
    });
    const [run] = f.runs.list('pod');
    expect(run).toMatchObject({
      state: 'completed',
      cleanup: 'uncertain',
      inputTokens: 7,
      outputTokens: 3,
      operationDiagnostic: {
        reviewerRunId: run?.id,
        stage: 'cleanup',
        cause: { code: 'DOCKER_NETWORK_REMOVE_TIMEOUT' },
      },
    });
    const next = f.service.executor(f.pod(), f.config, f.config.ai.main, 'review');
    await expect(next({ prompt: 'Do not replay', timeout: 5000 })).rejects.toMatchObject({
      code: 'REVIEWER_RECONCILIATION_REQUIRED',
    });
    expect(f.manager.execStreaming).toHaveBeenCalledOnce();
  });

  it('keeps the first operation cause alongside cleanup failure for measured reviewer cleanup diagnostics', async () => {
    const f = await fixture();
    f.config.execution.target = 'sandbox';
    const earlier = new AutopodError('private exec response', 'EXEC_INTERRUPTED', 409);
    const cleanup = new AutopodError('private delete response', 'AZURE_SANDBOX_TIMEOUT', 504);
    vi.mocked(f.manager.execInContainer).mockRejectedValueOnce(earlier);
    vi.mocked(f.manager.kill).mockRejectedValueOnce(cleanup);
    await expect(f.execute({ prompt: 'Review', timeout: 5000 })).rejects.toMatchObject({
      code: 'REVIEWER_CLEANUP_UNCONFIRMED',
    });
    const [run] = f.runs.list('pod');
    expect(run?.operationDiagnostic).toMatchObject({
      reviewerRunId: run?.id,
      stage: 'runtime home setup',
      cause: { code: 'EXEC_INTERRUPTED', statusCode: 409 },
      cleanupCause: { code: 'AZURE_SANDBOX_TIMEOUT', statusCode: 504 },
    });
    expect(JSON.stringify(run)).not.toContain('private');
  });

  it.each([
    'absent',
    'present',
    'unverified',
    'transport',
    'stale',
    'changed',
    'unknown',
    'active',
    'no-id',
    'malformed-id',
    'unknown-allocation',
    'wrong-launch',
    'new-blocker',
  ] as const)('checks only exact eligible measured reviewer cleanup (%s)', async (outcome) => {
    const f = await fixture();
    f.config.execution.target = 'sandbox';
    vi.mocked(f.manager.kill).mockRejectedValueOnce(new Error('cleanup unavailable'));
    await expect(f.execute({ prompt: 'Prior review', timeout: 5000 })).rejects.toMatchObject({
      code: 'REVIEWER_CLEANUP_UNCONFIRMED',
    });
    const [run] = f.runs.list('pod');
    if (!run) throw new Error('Missing prior reviewer');
    const invalid = {
      unknown: 'input_tokens=NULL',
      active: "state='running'",
      'no-id': 'container_id=NULL',
      'malformed-id': "container_id='..'",
      'unknown-allocation': 'allocation_attempted=NULL',
      'wrong-launch': "configuration_digest='other-launch'",
    };
    const ineligible = Object.hasOwn(invalid, outcome);
    if (ineligible)
      f.db
        .prepare(
          `UPDATE isolated_reviewer_runs SET ${invalid[outcome as keyof typeof invalid]} WHERE id=?`,
        )
        .run(run.id);
    f.setPod({ status: 'validating' });
    const fetch = vi.fn(async (_input: string | URL, _init?: RequestInit) => {
      if (outcome === 'stale') f.setPod({ lifecycleGeneration: f.pod().lifecycleGeneration + 1 });
      if (outcome === 'transport') throw new Error('ordinary 404');
      if (outcome === 'changed')
        f.db
          .prepare('UPDATE isolated_reviewer_runs SET container_id=? WHERE id=?')
          .run('different-id', run.id);
      if (outcome === 'new-blocker') {
        f.runs.cleaned(run.id, true);
        f.runs.reserve('new-blocker', f.pod(), f.config, f.config.ai.main);
        f.runs.cleaned(run.id, false);
      }
      if (outcome === 'present') return Response.json({ id: 'review-container', state: 'Stopped' });
      return Response.json(
        {
          title: outcome === 'unverified' ? 'SandboxGroupNotFound' : 'SandboxNotFound',
          status: 404,
        },
        { status: 404 },
      );
    });
    const azure = new SandboxContainerManager(
      new AzureSandboxApiClient(
        {
          subscriptionId: 'test-subscription',
          resourceGroup: 'test-group',
          location: 'swedencentral',
          credential: {
            getToken: async () => ({
              token: 'test-token',
              expiresOnTimestamp: Date.now() + 60_000,
            }),
          },
          fetch,
        },
        f.options.logger,
      ),
      f.options.logger,
    );
    f.manager.observeExactSandbox = azure.observeExactSandbox.bind(azure);
    // Ensure the later synthetic reservation really sorts after this run.
    if (outcome === 'new-blocker')
      f.db
        .prepare('UPDATE isolated_reviewer_runs SET created_at=? WHERE id=?')
        .run('2000-01-01T00:00:00.000Z', run.id);
    const before = f.runs.get('pod', run.id);
    const finalReviewer = f.service.executor(f.pod(), f.config, f.config.ai.main);
    const confirm = finalReviewer.confirmPriorReviewerCleanup;
    if (!confirm) throw new Error('Missing final cleanup observer');
    const check = confirm(() => {}, new AbortController().signal);
    if (outcome === 'stale')
      await expect(check).rejects.toMatchObject({ code: 'REVIEWER_SUPERSEDED' });
    else if (outcome === 'absent') {
      await expect(check).resolves.toBeNull();
      f.config.workflow.reviewerTokenBudget = 10;
      await expect(finalReviewer({ prompt: 'Final review', timeout: 5000 })).rejects.toMatchObject({
        code: 'REVIEWER_BUDGET_EXHAUSTED',
        recordedTokens: 10,
      });
      expect(f.runs.list('pod')).toHaveLength(1);
    } else
      await expect(check).resolves.toContain(outcome === 'new-blocker' ? 'new-blocker' : run.id);
    expect(fetch).toHaveBeenCalledTimes(ineligible ? 0 : 1);
    if (!ineligible) {
      const [input, init] = fetch.mock.calls[0] ?? [];
      expect(new URL(String(input)).pathname).toMatch(/\/sandboxes\/review-container$/);
      expect(init?.method).toBe('GET');
    }
    expect(f.manager.kill).toHaveBeenCalledExactlyOnceWith('review-container');
    expect(f.manager.spawn).toHaveBeenCalledOnce();
    expect(f.manager.execStreaming).toHaveBeenCalledOnce();
    expect(f.runs.get('pod', run.id)).toMatchObject({
      ...before,
      ...(outcome === 'changed' && { containerId: 'different-id' }),
      updatedAt: expect.any(String),
      cleanup: outcome === 'absent' ? 'clean' : 'uncertain',
      requiresReconciliation: outcome !== 'absent',
    });
  });

  it('bounds concurrent measured reviewer cleanup and discards late absence after timeout', async () => {
    const f = await fixture();
    f.config.execution.target = 'sandbox';
    vi.mocked(f.manager.kill).mockRejectedValueOnce(new Error('cleanup unavailable'));
    await expect(f.execute({ prompt: 'Prior review', timeout: 5000 })).rejects.toMatchObject({
      code: 'REVIEWER_CLEANUP_UNCONFIRMED',
    });
    f.setPod({ status: 'validating' });
    const confirm = f.service.executor(
      f.pod(),
      f.config,
      f.config.ai.main,
    ).confirmPriorReviewerCleanup;
    if (!confirm) throw new Error('Missing final cleanup observer');
    const transport = deferred<{ kind: 'absent' }>();
    const started = deferred();
    const deadline = new AbortController();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(deadline.signal);
    const observe = vi.fn(async (_id: string, _signal: AbortSignal) => {
      started.resolve();
      return transport.promise;
    });
    f.manager.observeExactSandbox = observe;
    const signal = new AbortController().signal;
    try {
      const first = confirm(() => {}, signal);
      await started.promise;
      expect(timeout).toHaveBeenCalledExactlyOnceWith(5000);
      await expect(confirm(() => {}, signal)).resolves.toContain('cleanup is unconfirmed');
      deadline.abort();
      await expect(first).resolves.toContain('cleanup is unconfirmed');
      await expect(confirm(() => {}, signal)).resolves.toContain('cleanup is unconfirmed');
      transport.resolve({ kind: 'absent' });
      await transport.promise;
      expect(observe).toHaveBeenCalledOnce();
      expect(observe.mock.calls[0]?.[1].aborted).toBe(true);
      expect(f.runs.list('pod')[0]?.cleanup).toBe('uncertain');
      expect(f.manager.kill).toHaveBeenCalledOnce();
      expect(f.manager.spawn).toHaveBeenCalledOnce();
      expect(f.manager.execStreaming).toHaveBeenCalledOnce();
    } finally {
      timeout.mockRestore();
    }
  });

  it('retains cleanup failure and requires confirmed reaping before another invocation', async () => {
    const f = await fixture();
    vi.mocked(f.manager.kill).mockRejectedValueOnce(new Error('transport unavailable'));
    await expect(f.execute({ prompt: 'Review', timeout: 5000 })).rejects.toThrow('cleanup');
    await expect(f.execute({ prompt: 'Retry', timeout: 5000 })).rejects.toThrow('reconciliation');
    await f.service.recover();
    expect(f.runs.pending()).toEqual([]);
    await f.execute({ prompt: 'Next measured review', timeout: 5000 });
  });

  it('reports a retry blocker for unmetered usage until an operator accepts it', async () => {
    const f = await fixture();
    vi.mocked(f.manager.execStreaming).mockImplementation(async () => ({
      stdout: Readable.from(['{"result":"Review"}']),
      stderr: Readable.from([]),
      exitCode: Promise.resolve(0),
      kill: vi.fn(async () => {}),
    }));
    expect(f.execute.retryBlocker?.()).toBeNull();
    await f.execute({ prompt: 'Review', timeout: 5000 });
    expect(f.execute.retryBlocker?.()).toMatch(/requires reconciliation/);
    const [run] = f.runs.list('pod');
    if (!run) throw new Error('missing run');
    await expect(
      f.service.reconcile('pod', run.id, 'operator', 'Provider usage unavailable'),
    ).resolves.toMatchObject({
      state: 'uncertain',
      cleanup: 'clean',
      usageBasis: 'unknown-accepted',
      inputTokens: null,
      outputTokens: null,
    });
    expect(f.execute.retryBlocker?.()).toBeNull();
    expect(f.manager.spawn).toHaveBeenCalledOnce();
    expect(f.manager.execStreaming).toHaveBeenCalledOnce();
    expect(f.manager.kill).toHaveBeenCalledExactlyOnceWith('review-container');
    await f.execute({ prompt: 'Explicit next review', timeout: 5000 });
    expect(f.manager.spawn).toHaveBeenCalledTimes(2);
  });

  it('retries unconfirmed cleanup during reconciliation and never reruns inference', async () => {
    const f = await fixture();
    vi.mocked(f.manager.kill).mockRejectedValueOnce(new Error('transport unavailable'));
    await expect(f.execute({ prompt: 'Review', timeout: 5000 })).rejects.toThrow('cleanup');
    const [run] = f.runs.list('pod');
    if (!run) throw new Error('missing run');
    vi.mocked(f.manager.kill).mockRejectedValueOnce(new Error('still unavailable'));
    await expect(f.service.reconcile('pod', run.id, 'operator', 'Reap')).rejects.toThrow(
      'cleanup is not confirmed',
    );
    const reconciled = await f.service.reconcile('pod', run.id, 'operator', 'Reap');
    expect(reconciled).toMatchObject({ state: 'completed', cleanup: 'clean' });
    expect(f.manager.kill).toHaveBeenLastCalledWith('review-container');
    expect(f.manager.execStreaming).toHaveBeenCalledOnce();
    await f.execute({ prompt: 'Next measured review', timeout: 5000 });
  });

  it('refuses to reap a live reviewer even when its cleanup is already uncertain', async () => {
    const f = await fixture();
    const id = 'review-00000000-0000-4000-8000-000000000009';
    f.runs.reserve(id, createPodRepository(f.db).getOrThrow('pod'), f.config, f.config.ai.main);
    f.runs.attach(id, 'live-container');
    f.runs.cleaned(id, false);
    await expect(f.service.reconcile('pod', id, 'operator', 'x')).rejects.toThrow('still active');
    expect(f.manager.kill).not.toHaveBeenCalled();
  });

  // Waits out the real 2 s runner deadline plus process teardown.
  it(
    'lets the runner deadline win so a stalled CLI surfaces its staged log',
    async () => {
      const f = await fixture();
      let exit: (code: number) => void = () => {};
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      vi.mocked(f.manager.execStreaming).mockImplementation(async () => ({
        stdout,
        stderr,
        exitCode: new Promise<number>((resolve) => {
          exit = resolve;
        }),
        // Remote kill and log readback are network round trips in a real sandbox.
        kill: vi.fn(async () => {
          await new Promise((resolve) => setTimeout(resolve, 60));
          stdout.end();
          stderr.end();
          exit(143);
        }),
      }));
      vi.mocked(f.manager.readFile).mockImplementation(async () => {
        await new Promise((resolve) => setTimeout(resolve, 60));
        return 'API Error 529 overloaded; retrying in 32s';
      });

      const error = await f.execute({ prompt: 'Review', timeout: 2_000 }).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(ContainerReviewerUnavailableError);
      expect(error).toMatchObject({ kind: 'timeout' });
      expect((error as Error).message).toMatch(/^Container reviewer timed out after \d+ms: /);
      expect((error as Error).message).toContain('API Error 529 overloaded');
      expect(f.db.prepare('SELECT state, failure_kind FROM isolated_reviewer_runs').get()).toEqual({
        state: 'uncertain',
        failure_kind: 'timeout',
      });
    },
    INTEGRATION_TEST_TIMEOUT_MS,
  );

  it('names the stage that consumed the attempt deadline', async () => {
    const f = await fixture();
    vi.mocked(f.manager.writeFile).mockImplementation(() => new Promise<void>(() => {}));

    const error = await f.execute({ prompt: 'Review', timeout: 200 }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ContainerReviewerUnavailableError);
    expect(error).toMatchObject({ kind: 'timeout' });
    expect((error as Error).message).toMatch(
      /^Isolated reviewer timed out during credential injection after \d+s$/,
    );
    expect(f.manager.execStreaming).not.toHaveBeenCalled();
  });
});
