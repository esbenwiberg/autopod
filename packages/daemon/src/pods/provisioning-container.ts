import { randomBytes } from 'node:crypto';
import { rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  AutopodError,
  CONTAINER_HOME_DIR,
  generateId,
  INPUTS_CONTAINER_DIR,
  resolveContainerNanoCpus,
} from '@autopod/shared';
import type { LaunchRegistryMaterial } from '../configuration/execution-credentials.js';
import { containerMemoryRequestBytes } from '../containers/container-memory.js';
import { HOST_NETWORK_CAPACITY } from '../containers/docker-network-capacity.js';
import { computeNetworkPolicyAllowlist } from '../containers/docker-network-manager.js';
import { launchSidecarSpec } from '../containers/launch-sidecars.js';
import { resolveSidecarSpec, sidecarPodEnv } from '../containers/sidecar-resolver.js';
import { inputBundleVerificationCommand } from '../inputs/input-bundle-delivery.js';
import type { ContainerSpawnConfig } from '../interfaces/container-manager.js';
import { RUNTIME_TELEMETRY_OPT_OUT_ENV } from '../runtime-env.js';
import { ensureClaudeStateDir } from '../runtimes/claude-state-store.js';
import { ensureCodexStateDir } from '../runtimes/codex-state-store.js';
import { buildValidationContextEnv } from '../validation/validation-context-env.js';
import { gitWorktreeIdentity } from '../worktrees/allocation-identity.js';
import { AgentContinuationSupersededError } from './continuation-preflight.js';
import { dockerNetworkCapacityWait } from './execution-capacity-retry.js';
import {
  assertIndependentGuestStorage,
  independentRecoveryResource,
} from './independent-recovery-guest.js';
import { launchBlocked } from './independent-recovery-launch.js';
import { mergeMcpServers } from './injection-merger.js';
import { resolvePodSpawnImage, verifySandboxWarmImageAccess } from './provisioning-image-policy.js';
import {
  dataDir,
  ensureSeriesArtifactsDir,
  materializeSpecContextFiles,
  POD_ARTIFACTS_CONTAINER_DIR,
  SPEC_CONTEXT_CONTAINER_DIR,
} from './provisioning-materials.js';
import type { ProvisioningCaptured, ProvisioningLiveDependencies } from './provisioning-ports.js';
import type { WorkspacePrepared } from './provisioning-workspace.js';
import { resolveRefRepoPat } from './reference-repos.js';
import { stageReferenceSnapshots } from './reference-snapshots.js';
import { addRuntimeNetworkDefaults } from './runtime-network-defaults.js';

type Captured = Pick<
  ProvisioningCaptured,
  | 'scheduleDockerNetworkCapacityRetry'
  | 'allocateHostPort'
  | 'CONTAINER_APP_PORT'
  | 'execFileAsync'
  | 'podRepo'
  | 'profileStore'
  | 'containerManagerFactory'
  | 'worktreeManager'
  | 'networkManager'
  | 'sidecarManager'
  | 'mcpBaseUrl'
  | 'logger'
  | 'executionCredentialsFor'
  | 'injectionsForPod'
  | 'startHaproxyDenyReceiver'
  | 'hostnameFromUrl'
  | 'portFromUrl'
>;

export function createProvisioningContainer(
  deps: Pick<
    ProvisioningLiveDependencies,
    'launchConfiguration' | 'githubAuth' | 'warmImageExists'
  >,
  captured: Captured,
) {
  const {
    scheduleDockerNetworkCapacityRetry,
    allocateHostPort,
    CONTAINER_APP_PORT,
    execFileAsync,
    podRepo,
    profileStore,
    containerManagerFactory,
    worktreeManager,
    networkManager,
    sidecarManager,
    mcpBaseUrl,
    logger,
    executionCredentialsFor,
    injectionsForPod,
    startHaproxyDenyReceiver,
    hostnameFromUrl,
    portFromUrl,
  } = captured;
  async function prepareContainer(input: WorkspacePrepared) {
    const { pod, launchConfig, profile, providerPreflight, podId, worktreePath, bareRepoPath } =
      input;
    const { emitStatus, stagedReferenceArchivePaths } = input.run;
    const { allocation } = input;
    const checkpointRepo = podRepo.retainedCheckpoints;
    const checkpoint = checkpointRepo?.latest(podId);
    const savedHost = checkpoint?.savedHost;
    const independent = podRepo.independentRecoveryBinding?.(podId);
    const resourceIdentity =
      pod.executionTarget === 'local'
        ? (podRepo.retainedCheckpoints?.providerIdentity?.(podId, pod.lifecycleGeneration) ?? podId)
        : podId;
    // Select container manager based on execution target
    const containerManager = containerManagerFactory.get(pod.executionTarget);
    if (independent && !containerManager.getExecutionMetadata)
      throw launchBlocked('This runner cannot attest a private workspace for an independent task.');
    // Fail before allocating network/sidecars if retained reference bytes are unavailable.
    const inputBundle = launchConfig ? launchConfig.work.inputBundle : pod.inputBundle;
    let inputsHostPath: string | null = null;
    if (inputBundle) {
      const store = podRepo.inputBundles;
      if (!store)
        throw new AutopodError(
          'Reference input storage is unavailable',
          'INPUT_BUNDLES_UNAVAILABLE',
          503,
        );
      inputsHostPath = await store.materialize(inputBundle, pod.userId, dataDir());
    }

    // Compute initial network config — this creates the per-pod bridge
    // so sidecars can join it. The firewall script built here does NOT
    // yet include sidecar IPs; we rebuild it below once sidecars are up
    // and their bridge IPs are known.
    let networkName: string | undefined;
    let firewallScript: string | undefined;
    let initialMergedMcpServers: import('@autopod/shared').InjectedMcpServer[] | undefined;
    let daemonGatewayIp: string | undefined;
    let sandboxAllowedHosts: string[] | undefined;
    const runtimeNetworkPolicy = addRuntimeNetworkDefaults(
      launchConfig && pod.requireSidecars.length > 0 && !profile.networkPolicy?.enabled
        ? { enabled: true, mode: 'allow-all', allowedHosts: [] }
        : profile.networkPolicy,
      profile,
      pod.runtime,
      providerPreflight.manifestProvider,
      providerPreflight.account,
    );
    const runtimeNetworkPolicyMode = runtimeNetworkPolicy?.enabled
      ? (runtimeNetworkPolicy.mode ?? 'restricted')
      : undefined;
    if (pod.executionTarget === 'sandbox' && runtimeNetworkPolicy?.enabled) {
      initialMergedMcpServers = mergeMcpServers(
        injectionsForPod(pod).mcpServers,
        profile.mcpServers,
      );
      sandboxAllowedHosts = computeNetworkPolicyAllowlist(
        runtimeNetworkPolicy,
        initialMergedMcpServers,
        hostnameFromUrl(mcpBaseUrl),
        profile.privateRegistries,
      );
    }
    const previousWait = dockerNetworkCapacityWait(pod);
    if (previousWait && (!networkManager || !runtimeNetworkPolicy?.enabled))
      throw new AutopodError(
        'The Docker network required by the waiting pod is no longer configured.',
        'DOCKER_NETWORK_UNAVAILABLE',
        503,
      );
    if (networkManager && pod.executionTarget === 'local' && runtimeNetworkPolicy?.enabled) {
      initialMergedMcpServers ??= mergeMcpServers(
        injectionsForPod(pod).mcpServers,
        profile.mcpServers,
      );
      const assertCurrent = () => {
        const current = podRepo.getOrThrow(podId);
        if (
          current.status !== 'provisioning' ||
          current.lifecycleGeneration !== input.lifecycleGeneration
        )
          throw new AgentContinuationSupersededError();
        return current;
      };
      daemonGatewayIp = await networkManager.getGatewayIp(resourceIdentity);
      assertCurrent();
      try {
        const netConfig = await networkManager.buildNetworkConfig(
          runtimeNetworkPolicy,
          initialMergedMcpServers,
          daemonGatewayIp,
          profile.privateRegistries,
          resourceIdentity,
          [],
          [hostnameFromUrl(mcpBaseUrl)],
          portFromUrl(mcpBaseUrl),
          ...(allocation ? ([true, allocation] as const) : []),
        );
        assertCurrent();
        if (netConfig) {
          networkName = netConfig.networkName;
          firewallScript = netConfig.firewallScript;
        }
      } catch (error) {
        const current = assertCurrent();
        const checkpoint = podRepo.retainedCheckpoints?.latest(podId);
        // Only this first bridge allocation can yield. Handoffs and explicit
        // recovery dispatches have their own custody and cannot be replayed here.
        if (
          error instanceof AutopodError &&
          error.code === HOST_NETWORK_CAPACITY &&
          input.allowNetworkCapacityWait &&
          !current.containerId &&
          !(checkpoint && !checkpoint.checked) &&
          !podRepo.retainedCoding?.isOwner(podId) &&
          !podRepo.recoveryForks?.child(podId) &&
          scheduleDockerNetworkCapacityRetry?.(current, {
            worktreePath,
            bareRepoPath,
            isRecovery: input.isRecovery,
          })
        )
          return { kind: 'halted' as const };
        throw error;
      }
      if (previousWait) {
        podRepo.update(podId, { infrastructureFailure: null });
        emitStatus('Docker subnet allocated — provisioning.');
      }
    }

    // Allocate a host port for the container's app server
    const hostPort = allocateHostPort();

    // For .NET templates, cap MSBuild node count to half the available CPUs
    // (min 2, max 4) to prevent dozens of MSBuild workers from exhausting memory.
    const template = profile.template ?? 'node24';
    const isDotnet = template.startsWith('dotnet');

    // Registry authentication is independent from Azure DevOps Git/REST auth.
    const effectiveRegistryPat = profile.registryPat ?? null;
    const launchCredentials = launchConfig ? executionCredentialsFor(launchConfig) : undefined;
    const launchRegistry: LaunchRegistryMaterial | null =
      launchConfig && launchCredentials ? await launchCredentials.registries(launchConfig) : null;

    // Resolve sidecar specs up front so their env vars (e.g. Dagger's
    // _EXPERIMENTAL_DAGGER_RUNNER_HOST) can be baked into the pod container
    // env before spawn. Sidecar validation already ran at createSession, so
    // a null spec here is a config change between create and spawn; treat
    // as a hard error rather than silently skipping.
    const sidecarSpecs: { name: string; spec: import('@autopod/shared').SidecarSpec }[] = [];
    const sidecarEnv: Record<string, string> = {};
    for (const name of pod.requireSidecars) {
      if (launchConfig) {
        const resolved = launchSidecarSpec(launchConfig, name, randomBytes(32).toString('hex'));
        sidecarSpecs.push({ name, spec: resolved.spec });
        Object.assign(sidecarEnv, resolved.podEnv);
        continue;
      }
      const spec = resolveSidecarSpec(profile, name);
      if (!spec) {
        throw new AutopodError(
          `Sidecar '${name}' is no longer available on profile '${profile.name}'`,
          'INVALID_SIDECAR',
          409,
        );
      }
      sidecarSpecs.push({ name, spec });
    }
    for (const { spec } of sidecarSpecs) {
      Object.assign(sidecarEnv, sidecarPodEnv(spec));
    }
    if (sidecarSpecs.length > 0 && !sidecarManager) {
      throw new AutopodError(
        `Pod ${podId} requires sidecars but no SidecarManager is configured on the daemon`,
        'MISCONFIGURED_DAEMON',
        500,
      );
    }
    if (sidecarSpecs.length > 0 && !networkName) {
      throw new AutopodError(
        `Pod ${podId} requires sidecars; profile must have a networkPolicy enabled so sidecars and the pod share an isolated network`,
        'INVALID_CONFIGURATION',
        400,
      );
    }

    // Spawn sidecars FIRST on the per-pod bridge so the pod container's
    // firewall can be built with the sidecar IPs pre-allowlisted. If we
    // spawned the pod first, its iptables OUTPUT chain would REJECT every
    // packet to the sidecar before the sidecar even had an IP — the bug
    // that produced the "Connection refused" we chased.
    const startedSidecars: Record<string, string> = {};
    const sidecarIps: string[] = [];
    if (sidecarSpecs.length > 0 && sidecarManager && networkName) {
      try {
        for (const { name, spec } of sidecarSpecs) {
          emitStatus(`Spawning sidecar '${name}'…`);
          const handle = await sidecarManager.spawn({ spec, podId, networkName });
          startedSidecars[name] = handle.containerId;
          await sidecarManager.waitHealthy(handle, spec);
          const ip = await sidecarManager.getBridgeIp(handle, networkName);
          if (ip) {
            sidecarIps.push(ip);
          } else {
            logger.warn(
              { podId, sidecarName: name, containerId: handle.containerId },
              'Sidecar has no IP on the pod network — pod firewall may block traffic to it',
            );
          }
        }
        podRepo.update(podId, { sidecarContainerIds: startedSidecars });
      } catch (err) {
        logger.error(
          { err, podId, started: startedSidecars },
          'Sidecar spawn failed — cleaning up',
        );
        for (const id of Object.values(startedSidecars)) {
          await sidecarManager.kill(id).catch((killErr) => {
            logger.warn({ killErr, containerId: id }, 'Failed to kill partial sidecar');
          });
        }
        throw err;
      }
    }

    // Rebuild the firewall script with sidecar IPs AND DNS names allowed
    // through the pod's firewall. The IP list unblocks iptables; the DNS
    // name list unblocks dnsmasq — both are required. Without the DNS
    // piece the pod's CLI resolves the sidecar to NXDOMAIN and never
    // gets as far as iptables to notice the IP is allowed.
    if (
      sidecarSpecs.length > 0 &&
      networkManager &&
      initialMergedMcpServers &&
      daemonGatewayIp &&
      runtimeNetworkPolicy?.enabled
    ) {
      const finalConfig = await networkManager.buildNetworkConfig(
        runtimeNetworkPolicy,
        initialMergedMcpServers,
        daemonGatewayIp,
        profile.privateRegistries,
        resourceIdentity,
        sidecarIps,
        [hostnameFromUrl(mcpBaseUrl)],
        portFromUrl(mcpBaseUrl),
      );
      if (finalConfig) {
        firewallScript = finalConfig.firewallScript;
      }
    }

    const referencePolicy = deps.launchConfiguration;
    const frozenReferences =
      launchConfig && referencePolicy
        ? await stageReferenceSnapshots(launchConfig, worktreeManager, () =>
            referencePolicy.assertCurrentCapabilities(launchConfig),
          )
        : new Map<string, Buffer>();

    // Clone authenticated profile references before provisioning so auth/clone failures
    // cannot leave a partial pod and daemon credentials never cross into the container.
    const stagedReferenceRepos = new Map<
      string,
      { archivePath: string; containerArchive: string }
    >();
    try {
      for (const repo of launchConfig ? [] : (pod.referenceRepos ?? [])) {
        if (!repo.sourceProfile) continue;
        const credential = await resolveRefRepoPat(repo, profileStore, deps.githubAuth, logger);
        if (!credential) continue;
        const sourceProfile = profileStore.get(repo.sourceProfile);
        if (!sourceProfile) {
          throw new Error(`Reference repo profile ${repo.sourceProfile} was not found`);
        }
        const refId = generateId(8);
        const refWorktree = await worktreeManager.create({
          repoUrl: repo.url,
          branch: `autopod/ref-${podId}-${refId}`,
          baseBranch: sourceProfile.defaultBranch ?? 'main',
          sessionId: `ref-${podId}-${refId}`,
          pat: credential,
        });
        const archivePath = path.join(os.tmpdir(), `autopod-ref-${podId}-${refId}.tgz`);
        stagedReferenceArchivePaths.add(archivePath);
        try {
          await execFileAsync(
            'tar',
            ['--exclude=.git', '-czf', archivePath, '-C', refWorktree.worktreePath, '.'],
            { timeout: 60_000 },
          );
        } finally {
          await worktreeManager.cleanup(refWorktree.worktreePath).catch(() => {});
        }
        stagedReferenceRepos.set(repo.mountPath, {
          archivePath,
          containerArchive: `/tmp/.autopod-ref-${refId}.tgz`,
        });
      }
    } catch (err) {
      await Promise.all(
        [...stagedReferenceRepos.values()].map(({ archivePath }) =>
          rm(archivePath, { force: true }),
        ),
      );
      throw err;
    }

    // Spawn container with port mapping so daemon + user can reach the app
    // Prefer the per-profile warm image when one has been built — that's
    // where customisations like Serena / roslyn-codelens-mcp live. Fall
    // back to the bare base image only when no warm image exists.
    const spawnImage =
      launchConfig && deps.launchConfiguration
        ? await deps.launchConfiguration.prepareEnvironment(launchConfig)
        : resolvePodSpawnImage(profile, template, pod.executionTarget);
    if (pod.executionTarget === 'sandbox') {
      await verifySandboxWarmImageAccess(profile, spawnImage, deps.warmImageExists);
    }
    emitStatus(
      pod.executionTarget === 'sandbox'
        ? `Creating sandbox (${profile.template})…`
        : `Spawning container (${profile.template})…`,
    );
    logger.info(
      { podId, image: spawnImage, warm: Boolean(profile.warmImageTag) },
      'Spawning pod container',
    );

    const hostPreviewUrl = `http://127.0.0.1:${hostPort}`;
    const containerPreviewUrl = `http://127.0.0.1:${CONTAINER_APP_PORT}`;
    const containerEnv: Record<string, string> = {
      POD_ID: podId,
      ...RUNTIME_TELEMETRY_OPT_OUT_ENV,
      ...buildValidationContextEnv({
        podId,
        headBranch: pod.branch,
        baseBranch: pod.baseBranch ?? profile.defaultBranch ?? 'main',
        startCommitSha: pod.startCommitSha,
      }),
      PORT: String(CONTAINER_APP_PORT),
      HOST: '0.0.0.0', // bind to all interfaces inside container for Docker port forwarding
      // Docker pods get native port mapping. Sandbox pods get a daemon-owned
      // host-port proxy for humans, while in-container tooling still needs
      // the app's loopback URL.
      PREVIEW_URL: pod.executionTarget === 'local' ? hostPreviewUrl : containerPreviewUrl,
      ...(isDotnet
        ? {
            MSBUILDNODECOUNT: '4',
            // Disable MSBuild's TerminalLogger — it crashes with ArgumentOutOfRangeException
            // when terminal dimensions are unavailable (non-TTY exec contexts).
            MSBUILDTERMINALLOGGER: 'false',
          }
        : {}),
      ...sidecarEnv,
    };

    // Per-pod conversation-history directories. Bind-mounted into the container
    // so session state survives container respawns (sleep/wake, crash recovery).
    // Wired for Claude and Codex; Copilot still respawns fresh.
    let claudeStateDir: string | null = null;
    if (!savedHost && pod.runtime === 'claude') {
      try {
        claudeStateDir = await ensureClaudeStateDir(
          podRepo.retainedCoding?.sessionNamespace(podId) ?? podId,
        );
      } catch (err) {
        logger.warn(
          { err, podId },
          'Failed to create Claude state dir — resume across container respawns will fail',
        );
      }
    }

    let codexStateDir: string | null = null;
    if (!savedHost && pod.runtime === 'codex') {
      try {
        codexStateDir = await ensureCodexStateDir(
          podRepo.retainedCoding?.sessionNamespace(podId) ?? podId,
        );
      } catch (err) {
        logger.warn(
          { err, podId },
          'Failed to create Codex state dir — resume across container respawns will fail',
        );
      }
    }

    const specContextHostPath = await materializeSpecContextFiles(
      podId,
      pod.specContextFiles,
      logger,
    );
    const seriesArtifactsHostPath = await ensureSeriesArtifactsDir(pod, logger);

    const recoveryFork = podRepo.recoveryForks?.child(podId);
    if (independent && !/^sha256:[a-f0-9]{64}$/.test(spawnImage))
      throw launchBlocked(
        'Independent tasks require a qualified immutable image with an empty workspace.',
      );
    if (
      (recoveryFork || podRepo.retainedCoding?.isOwner(podId)) &&
      !/^sha256:[a-f0-9]{64}$/.test(spawnImage)
    )
      throw new AutopodError(
        'Repair requires a prepared immutable Docker image ID',
        'REPAIR_IMAGE_UNVERIFIED',
        409,
      );
    if (allocation) {
      const source =
        worktreePath && bareRepoPath
          ? await gitWorktreeIdentity(
              worktreePath,
              allocation.recoveryId ? 'private-prepared' : 'shared-cache',
              bareRepoPath,
            ).catch(() => null)
          : null;
      if (!source || !allocation.matchesWorktree(source))
        allocation
          .begin('unsupported', worktreePath ?? 'workspace')
          .refuse('unverified', 'workspace-mount-does-not-match-producer');
    }
    if (podRepo.retainedCoding?.isOwner(podId)) podRepo.retainedCoding.assertOwned(podId);
    let containerId: string;
    let assertSavedHostCandidate: (() => void) | undefined;
    try {
      const spawnConfig: ContainerSpawnConfig = {
        image: spawnImage,
        ...(allocation ? { allocation } : {}),
        podId,
        ...(independent
          ? { resourceIdentity: independentRecoveryResource(independent) }
          : resourceIdentity !== podId
            ? { resourceIdentity }
            : {}),
        env: containerEnv,
        ports: [{ container: CONTAINER_APP_PORT, host: hostPort }],
        volumes: [
          ...(recoveryFork?.facts.prepared
            ? [
                {
                  host: recoveryFork.facts.prepared.packet,
                  container: '/autopod/recovery/handoff.json',
                  readOnly: true,
                },
              ]
            : []),
          ...(savedHost
            ? [
                {
                  host:
                    savedHost.prepared?.bare ??
                    (() => {
                      throw new Error('Saved-host bundle store unavailable');
                    })(),
                  container: '/mnt/saved-checkout.git',
                  readOnly: true,
                },
              ]
            : [
                ...(worktreePath ? [{ host: worktreePath, container: '/mnt/worktree' }] : []),
                ...(bareRepoPath ? [{ host: bareRepoPath, container: bareRepoPath }] : []),
              ]),
          ...(specContextHostPath
            ? [
                {
                  host: specContextHostPath,
                  container: SPEC_CONTEXT_CONTAINER_DIR,
                  readOnly: true,
                },
              ]
            : []),
          ...(inputsHostPath
            ? [{ host: inputsHostPath, container: INPUTS_CONTAINER_DIR, readOnly: true }]
            : []),
          ...(seriesArtifactsHostPath
            ? [{ host: seriesArtifactsHostPath, container: POD_ARTIFACTS_CONTAINER_DIR }]
            : []),
          ...(claudeStateDir
            ? [{ host: claudeStateDir, container: `${CONTAINER_HOME_DIR}/.claude/projects` }]
            : []),
          ...(codexStateDir
            ? [{ host: codexStateDir, container: `${CONTAINER_HOME_DIR}/.codex/sessions` }]
            : []),
        ],
        networkName,
        firewallScript,
        networkPolicyMode: runtimeNetworkPolicyMode,
        allowedHosts: sandboxAllowedHosts,
        // An omitted sandbox size resolves to the manager's configured default
        // bundle, not the generic Docker default (which would select 2XL-scale RAM).
        memoryBytes: containerMemoryRequestBytes(profile.containerMemoryGb, pod.executionTarget),
        nanoCpus: launchConfig
          ? launchConfig.resolvedExecution.main.cpus === null
            ? undefined
            : Math.floor(launchConfig.resolvedExecution.main.cpus * 1e9)
          : resolveContainerNanoCpus(process.env.CONTAINER_CPUS),
        onProgress: emitStatus,
      };
      if (savedHost && checkpoint && checkpointRepo) {
        if (
          !containerManager.spawnRetainedSandbox ||
          !containerManager.execRetainedSandbox ||
          inputBundle
        )
          throw new AutopodError(
            'Owned Sandbox create is unavailable',
            'SAVED_HOST_CHECKS_ONLY',
            409,
          );
        const custody = checkpointRepo.savedHostCandidateCustody(
          checkpoint.id,
          () => containerManager.executionResourceScope,
        );
        containerId = await containerManager.spawnRetainedSandbox(spawnConfig, custody);
        assertSavedHostCandidate = () => custody.assertCandidate(containerId);
        assertSavedHostCandidate();
      } else {
        containerId = await containerManager.spawn(spawnConfig);
      }
      if (independent) {
        await assertIndependentGuestStorage(containerManager, containerId, independent, spawnImage);
        podRepo.update(podId, { containerId, worktreePath });
      }
      const coding = podRepo.retainedCoding?.latest(podId);
      if (recoveryFork) {
        podRepo.recoveryForks!.append(recoveryFork.id, 'candidate', {
          containerId,
          generation: pod.lifecycleGeneration,
          expectedImage: spawnImage,
        });
        podRepo.update(podId, { containerId });
      }
      if (coding && podRepo.retainedCoding?.isOwner(podId)) {
        // Retain the returned identity before any further awaited preparation.
        podRepo.retainedCoding.append(coding.id, 'candidate', {
          containerId,
          generation: pod.lifecycleGeneration,
          expectedImage: spawnImage,
        });
        podRepo.update(podId, { containerId });
      }
      if (inputBundle) {
        try {
          const verification = await containerManager.execInContainer(
            containerId,
            inputBundleVerificationCommand(inputBundle),
            { timeout: 30_000 },
          );
          if (verification.exitCode !== 0)
            throw new AutopodError(
              'Reference input delivery verification failed',
              'INPUT_DELIVERY_MISMATCH',
              409,
            );
          emitStatus('Reference attachment bytes verified outside the checkout');
        } catch (error) {
          await containerManager
            .kill(containerId)
            .catch((cleanupError) =>
              logger.warn(
                { err: cleanupError, podId },
                'Failed to remove container after input verification failure',
              ),
            );
          throw error;
        }
      }
    } catch (err) {
      // Pod container failed to spawn — tear down sidecars we already
      // brought up so they don't leak on the per-pod bridge.
      if (sidecarManager) {
        for (const id of Object.values(startedSidecars)) {
          await sidecarManager.kill(id).catch(() => {});
        }
      }
      throw err;
    }

    // Restricted-mode pods run HAProxy as their egress allowlist; start
    // the denial receiver so blocked SNIs surface as pod events. Best
    // effort — failure here doesn't gate the pod.
    if (
      !savedHost &&
      profile.networkPolicy?.enabled &&
      profile.networkPolicy.mode === 'restricted'
    ) {
      await startHaproxyDenyReceiver(pod, containerId);
    }
    return {
      ...input,
      kind: 'ready' as const,
      pod,
      launchConfig,
      profile,
      containerManager,
      containerId,
      frozenReferences,
      stagedReferenceRepos,
      hostPreviewUrl,
      launchRegistry,
      effectiveRegistryPat,
      ...(assertSavedHostCandidate ? { assertSavedHostCandidate } : {}),
      ...(independent && { independentImage: spawnImage }),
    };
  }
  return { prepareContainer };
}

export type ContainerPrepared = Extract<
  Awaited<ReturnType<ReturnType<typeof createProvisioningContainer>['prepareContainer']>>,
  { kind: 'ready' }
>;
