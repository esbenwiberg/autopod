import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  createReadStream,
  createWriteStream,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { PassThrough, Transform, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { type ArtifactOutput, AutopodError, type NativeGoalProcessIdentity } from '@autopod/shared';
import type Database from 'better-sqlite3';
import Dockerode from 'dockerode';
import type { Logger } from 'pino';
import tar from 'tar-stream';
import type {
  ContainerExecutionMetadata,
  ContainerManager,
  ContainerSpawnConfig,
  ContainerStartOptions,
  DirectoryExtractionOptions,
  DockerWorkerExitEvidence,
  ExecOptions,
  ExecResult,
  FileWriteOptions,
  StreamingExecResult,
} from '../interfaces/container-manager.js';
import { extractManagedDockerOutput } from '../managed/output-extraction.js';
import {
  ownsArtifactChecksArchive,
  ownsArtifactChecksStop,
} from '../pods/artifact-checks-recovery-repository.js';
import { assertDeliveryCleanupResourceAvailable } from '../pods/delivery-cleanup-holds.js';
import {
  type AllocationScope,
  createRetainedAllocationInventory,
  isDockerNativeId,
} from '../pods/retained-allocation-inventory.js';
import {
  assertCheckpointResourceNotRetained,
  ownsInfrastructureRecoveryStop,
} from '../pods/retained-checkpoint-repository.js';
import {
  assertRetainedCleanupAvailable,
  assertRetainedCleanupBridgeAvailable,
  assertRetainedCleanupPathAvailable,
  assertRetainedCleanupResourceAvailable,
  withCleanupAllocationFence,
} from '../pods/retained-cleanup-repository.js';
import { ownsRetainedFinalizationStop } from '../pods/retained-finalization-repository.js';
import {
  ownsStalledWorkerArchive,
  ownsStalledWorkerStop,
} from '../pods/stalled-worker-recovery-repository.js';
import { boundOutput } from '../util/bounded-output.js';
import { assertDirectoryExtractionCurrent } from './directory-extraction-ownership.js';
import { ALLOCATION_LABEL, observeDockerEngine } from './docker-allocation-evidence.js';
import {
  boundedDockerCall,
  DOCKER_CALL_TIMEOUTS,
  DockerCallTimeoutError,
} from './docker-bounds.js';
import {
  alignMemoryToPageSize,
  createContainerWithStaleRetry,
  isExpectedDockerError,
} from './docker-helpers.js';
import {
  ExecInterruptedError,
  isObservedExitCode,
  unverifiedExecExit,
} from './exec-exit-evidence.js';
import { isExcludedPath, mirrorStagedDirectory } from './staged-directory-mirror.js';

const _dirname = dirname(fileURLToPath(import.meta.url));

// Load seccomp profile once at module init. If missing (e.g., test env), fall back to Docker default.
let SECCOMP_JSON: string | undefined;
try {
  SECCOMP_JSON = readFileSync(join(_dirname, 'seccomp-profile.json'), 'utf-8');
} catch {
  // Seccomp profile file not found — Docker will use its built-in default.
  SECCOMP_JSON = undefined;
}

// Top-level directories that exist in every base image with carefully chosen
// permissions. writeFile() must NOT include these as tar entries — doing so
// overwrites their ownership and mode (e.g. /tmp loses its 1777 sticky bit and
// becomes autopod-owned 0755), which combined with CapDrop=ALL (no
// CAP_DAC_OVERRIDE) prevents root inside the container from writing to them.
const SYSTEM_TOP_LEVEL_DIRS = new Set([
  'tmp',
  'etc',
  'var',
  'proc',
  'sys',
  'dev',
  'run',
  'root',
  'home',
  'usr',
  'bin',
  'sbin',
  'lib',
  'lib64',
  'boot',
  'mnt',
  'media',
  'srv',
  'opt',
]);

const REMOVE_TIMEOUT_RECHECK_DELAY_MS = 250;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function pathExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

function removeStaleSyncStagingDirs(hostPath: string): void {
  for (const entry of readdirSync(hostPath)) {
    if (entry.startsWith('.autopod-sync-') || entry.startsWith('.autopod-extract-')) {
      rmSync(join(hostPath, entry), { recursive: true, force: true });
    }
  }
}

function archiveEntryRelativePath(name: string, prefix: string): string {
  return name.startsWith(prefix) ? name.slice(prefix.length) : name;
}

function isLocalAutopodWarmImage(image: string): boolean {
  return image.startsWith('autopod/');
}

function warmImageProfileName(image: string): string {
  const withoutNamespace = image.slice('autopod/'.length);
  return withoutNamespace.split(/[:@]/)[0] ?? withoutNamespace;
}

interface DockerContainerManagerOptions {
  docker?: Dockerode;
  logger: Logger;
  imagePuller?: ImagePuller | null;
  managedDatabase?: Database.Database;
}

interface ImagePuller {
  canPull(image: string): boolean;
  pull(image: string): Promise<void>;
}

export class DockerContainerManager implements ContainerManager {
  readonly supportsStreamingExec = true;
  private docker: Dockerode;
  private logger: Logger;
  private imagePuller: ImagePuller | null;
  private managedDatabase?: Database.Database;
  private assertNotRetained(containerId: string) {
    if (this.managedDatabase) {
      assertDeliveryCleanupResourceAvailable(this.managedDatabase, containerId, 'local');
      assertCheckpointResourceNotRetained(this.managedDatabase, containerId, true);
    }
  }
  readonly supportsExecRecovery = true;

  constructor({ docker, logger, imagePuller, managedDatabase }: DockerContainerManagerOptions) {
    this.managedDatabase = managedDatabase;
    this.docker = docker ?? new Dockerode();
    this.logger = logger;
    this.imagePuller = imagePuller ?? null;
  }

  private async isContainerListedAsRunning(containerId: string): Promise<boolean> {
    try {
      const containers = await boundedDockerCall(
        this.docker.listContainers({ all: true, filters: { id: [containerId] } }),
        {
          label: 'container.list (start precheck)',
          timeoutMs: DOCKER_CALL_TIMEOUTS.inspect,
          logger: this.logger,
          containerId,
        },
      );
      return containers.some(
        (container) =>
          (container.Id === containerId ||
            container.Id.startsWith(containerId) ||
            containerId.startsWith(container.Id)) &&
          (container.State === 'running' || container.Status.startsWith('Up ')),
      );
    } catch (err) {
      this.logger.debug(
        { err, containerId },
        'Could not pre-check container running state before start',
      );
      return false;
    }
  }

  private async containerRemovedAfterTimeout(
    container: Dockerode.Container,
    containerId: string,
  ): Promise<boolean> {
    await sleep(REMOVE_TIMEOUT_RECHECK_DELAY_MS);

    try {
      await boundedDockerCall(container.inspect(), {
        label: 'container.inspect (remove-timeout recheck)',
        timeoutMs: DOCKER_CALL_TIMEOUTS.inspect,
        logger: this.logger,
        containerId,
      });
      return false;
    } catch (err: unknown) {
      if (isExpectedDockerError(err, [404])) {
        return true;
      }
      this.logger.warn(
        { containerId, err },
        'Could not confirm container removal after remove timeout',
      );
      return false;
    }
  }

  async ensureManagedContainer(config: ContainerSpawnConfig): Promise<string> {
    if (!config.managedSpecDigest) throw new Error('managed-spec-required');
    const container = this.docker.getContainer(
      `autopod-${config.resourceIdentity ?? config.podId}`,
    );
    try {
      const observed = await container.inspect();
      if (observed.Config.Labels?.['dispatcher.spec-digest'] !== config.managedSpecDigest) {
        throw new Error('managed-container-binding-conflict');
      }
      this.assertNotRetained(observed.Id);
      config.onCreated?.(observed.Id);
      this.assertNotRetained(observed.Id);
      if (!observed.State.Running) await container.start();
      if (!config.firewallScript) throw new Error('managed-firewall-required');
      await this.refreshFirewall(observed.Id, config.firewallScript);
      return observed.Id;
    } catch (error) {
      if (!isExpectedDockerError(error, [404])) throw error;
    }
    try {
      return await this.spawn(config);
    } catch (error) {
      // A concurrent creator wins the deterministic name. Never remove it or replace it.
      if (!isExpectedDockerError(error, [409])) throw error;
      return this.ensureManagedContainer(config);
    }
  }

  async spawn(config: ContainerSpawnConfig): Promise<string> {
    if (!this.managedDatabase) return this.spawnOwned(config);
    return withCleanupAllocationFence(
      this.managedDatabase,
      config.podId,
      {
        network: config.networkName,
        sources: (config.volumes ?? []).map((v) => v.host),
      },
      () => this.spawnOwned(config),
    );
  }

  private async spawnOwned(config: ContainerSpawnConfig): Promise<string> {
    const identity = config.resourceIdentity ?? config.podId;
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,180}$/.test(identity))
      throw new Error('Invalid Docker provider identity');
    const containerName = `autopod-${identity}`;
    const env = Object.entries(config.env).map(([k, v]) => `${k}=${v}`);

    await this.ensureImagePresent(config.image);

    // Build port bindings and exposed ports
    const exposedPorts: Record<string, object> = {};
    const portBindings: Record<string, { HostPort: string }[]> = {};
    if (config.ports) {
      for (const p of config.ports) {
        const key = `${p.container}/tcp`;
        exposedPorts[key] = {};
        portBindings[key] = [{ HostPort: String(p.host) }];
      }
    }

    // Build volume binds
    const binds: string[] = [];
    if (config.volumes) {
      for (const v of config.volumes) {
        binds.push(`${v.host}:${v.container}${v.readOnly ? ':ro' : ''}`);
      }
    }

    this.logger.info(
      { containerName, image: config.image, ports: config.ports, volumes: config.volumes },
      'Creating Docker container',
    );

    // Build security options: always block privilege escalation; add seccomp if available.
    const securityOpt: string[] = ['no-new-privileges:true'];
    if (SECCOMP_JSON) {
      securityOpt.push(`seccomp=${SECCOMP_JSON}`);
    }

    const alignedMemory = config.memoryBytes
      ? alignMemoryToPageSize(config.memoryBytes)
      : undefined;
    const hostConfig: Record<string, unknown> = {
      Binds: binds.length > 0 ? binds : undefined,
      PortBindings: Object.keys(portBindings).length > 0 ? portBindings : undefined,
      AutoRemove: false,
      // Reap orphaned agent/tool/test children across repeated execs. `sleep`
      // alone as PID 1 leaves zombies behind and makes /proc tree scans grow.
      Init: true,
      // Hard memory cap — prevents OOM kills from taking down the whole Docker VM.
      Memory: alignedMemory,
      // MemorySwap == Memory means the container's swap budget equals its RAM
      // budget (i.e. no extra swap is allocated). Without this cap, Docker
      // defaults to MemorySwap = 2 × Memory and a single heavy build can drain
      // the host's shared swap pool, OOM-killing siblings on tightly-allocated
      // hosts (notably Docker Desktop's small Linux VM).
      MemorySwap: alignedMemory,
      // Hard CPU cap — without it a single pod's `npm install` / build can
      // saturate every host core, and MAX_CONCURRENCY pods at once melt the
      // host. NanoCpus is billionths of a core (e.g. 2e9 == 2 cores). Omitted
      // when undefined (unbounded, the old behaviour).
      NanoCpus: config.nanoCpus,
      // Drop ALL capabilities — re-add only what is needed per use-case.
      CapDrop: ['ALL'],
      SecurityOpt: securityOpt,
    };

    if (config.networkName) {
      hostConfig.NetworkMode = config.networkName;
      // NET_ADMIN: iptables firewall rules.
      // SETGID/SETUID: dnsmasq drops privileges to `nobody` via setgroups +
      // setgid + setuid. Without these caps, dnsmasq exits at startup with
      // "failed to change group-id ...: Operation not permitted" — which makes
      // the firewall script fail (exit 5) and, with fail-closed mode, the pod
      // never spawns. The same caps are in Docker's default capability set;
      // we just have to add them back after CapDrop=ALL.
      hostConfig.CapAdd = [
        'NET_ADMIN',
        'SETGID',
        'SETUID',
        // Managed setup owns mounts; the root supervisor must reap a different uid's
        // process group before certifying exit. Worker execs drop uid and privileges.
        ...(config.managedSpecDigest ? ['CHOWN', 'FOWNER', 'DAC_OVERRIDE', 'KILL'] : []),
        ...(config.enableCapabilityDrop ? ['SETPCAP'] : []),
      ];
      // On Linux, host.docker.internal is not auto-added for custom bridge networks.
      // Inject it so containers can always reach the daemon's MCP endpoint.
      if (config.exposeHostGateway !== false) {
        hostConfig.ExtraHosts = ['host.docker.internal:host-gateway'];
      }
    }

    const scope = config.allocation;
    if (!scope && this.managedDatabase) {
      createRetainedAllocationInventory(this.managedDatabase)
        .scope(config.podId)
        ?.begin('unsupported', containerName)
        .refuse('unverified', 'unscoped-container-producer');
    }
    const receipts: {
      allocation: ReturnType<AllocationScope['begin']>;
      engineId: string | null;
    }[] = [];
    const assertAllocationAvailable = () => {
      if (!this.managedDatabase) return;
      assertRetainedCleanupAvailable(this.managedDatabase, config.podId);
      if (config.networkName)
        assertRetainedCleanupBridgeAvailable(this.managedDatabase, config.networkName);
      for (const mount of config.volumes ?? [])
        assertRetainedCleanupPathAvailable(this.managedDatabase, mount.host);
    };
    const createOnce = async (options: Dockerode.ContainerCreateOptions) => {
      assertAllocationAvailable();
      if (!scope) return this.docker.createContainer(options);
      const allocation = scope.begin('container', containerName);
      const engineId = await observeDockerEngine(this.docker, this.logger);
      assertAllocationAvailable();
      const created = await this.docker
        .createContainer({
          ...options,
          Labels: { ...options.Labels, [ALLOCATION_LABEL]: allocation.id },
        })
        .catch((err: unknown) => {
          if (isExpectedDockerError(err, [409]))
            allocation.refuse('reused-or-foreign', 'container-create-conflict');
          throw err;
        });
      if (isDockerNativeId(created.id)) allocation.createReply({ engineId, id: created.id });
      receipts.push({ allocation, engineId });
      return created;
    };

    // A retained replacement name is an observation identity, not authority to
    // discard a previous/uncertain allocation after a lost create reply.
    const create =
      config.managedSpecDigest || config.resourceIdentity
        ? (_docker: Dockerode, options: Dockerode.ContainerCreateOptions) => createOnce(options)
        : (docker: Dockerode, options: Dockerode.ContainerCreateOptions, logger: Logger) =>
            createContainerWithStaleRetry(
              docker,
              options,
              logger,
              this.managedDatabase ? (id) => this.assertNotRetained(id) : undefined,
              createOnce,
            );
    const reviewerEngine = config.onReviewerDockerBinding
      ? await observeDockerEngine(this.docker, this.logger)
      : null;
    const container = await create(
      this.docker,
      {
        Image: config.image,
        ...(config.managedSpecDigest || config.resourceIdentity
          ? {
              Labels: {
                ...(config.managedSpecDigest
                  ? { 'dispatcher.spec-digest': config.managedSpecDigest }
                  : {}),
                ...(config.resourceIdentity
                  ? {
                      'com.autopod.pod-id': config.podId,
                      'com.autopod.resource-identity': config.resourceIdentity,
                    }
                  : {}),
              },
            }
          : {}),
        name: containerName,
        Env: env,
        Cmd: ['sleep', 'infinity'],
        WorkingDir: config.workingDir ?? '/workspace',
        User: 'autopod',
        ExposedPorts: exposedPorts,
        HostConfig: hostConfig,
      },
      this.logger,
    );

    try {
      assertAllocationAvailable();
      config.onCreated?.(container.id);
      if (
        config.onReviewerDockerBinding &&
        reviewerEngine &&
        config.resourceIdentity === config.podId &&
        isDockerNativeId(container.id)
      ) {
        // A create reply alone does not bind this ID to an engine. Observe the
        // exact labeled allocation while present, bracketed by engine identity.
        const observed = await boundedDockerCall(container.inspect(), {
          label: 'container.inspect (reviewer creation)',
          timeoutMs: DOCKER_CALL_TIMEOUTS.inspect,
          logger: this.logger,
          containerId: container.id,
        }).catch(() => null);
        if (
          observed?.Id === container.id &&
          observed.Config?.Labels?.['com.autopod.pod-id'] === config.podId &&
          observed.Config.Labels['com.autopod.resource-identity'] === config.resourceIdentity &&
          (await observeDockerEngine(this.docker, this.logger)) === reviewerEngine
        )
          config.onReviewerDockerBinding(reviewerEngine, container.id);
      }
      this.assertNotRetained(container.id);
      await boundedDockerCall(container.start(), {
        label: 'container.start (spawn)',
        timeoutMs: DOCKER_CALL_TIMEOUTS.start,
        logger: this.logger,
        containerId: container.id,
      });
    } catch (err) {
      this.assertNotRetained(container.id);
      await boundedDockerCall(container.remove({ force: true }), {
        label: 'container.remove (start-failed cleanup)',
        timeoutMs: DOCKER_CALL_TIMEOUTS.remove,
        logger: this.logger,
        containerId: container.id,
      }).catch((cleanupErr) => {
        this.logger.warn(
          { err: cleanupErr, containerId: container.id },
          'Failed to remove container after start failure',
        );
      });
      throw err;
    }

    this.logger.info({ containerId: container.id, containerName }, 'Docker container started');

    // Apply firewall rules if provided.
    //
    // Fail-closed by default for `restricted` and `deny-all`: if iptables setup
    // fails, the container would otherwise run with unrestricted egress, which
    // silently turns a network-isolated pod into an open one. Tear down and
    // surface the error instead.
    //
    // `allow-all` always degrades gracefully — there is no isolation to lose.
    // Set `AUTOPOD_FAIL_OPEN_FIREWALL=1` to opt out (e.g. dev hosts without
    // iptables); doing so accepts the egress risk and is logged loudly.
    if (config.firewallScript) {
      const isolationMode =
        config.networkPolicyMode === 'deny-all' || config.networkPolicyMode === 'restricted';
      const failOpen = process.env.AUTOPOD_FAIL_OPEN_FIREWALL === '1';
      const failClosed = isolationMode && !failOpen;
      try {
        await this.refreshFirewall(container.id, config.firewallScript);
      } catch (err) {
        if (failClosed) {
          this.logger.error(
            {
              err,
              containerId: container.id,
              networkPolicyMode: config.networkPolicyMode,
            },
            'Firewall setup failed for isolated pod — aborting spawn (fail-closed)',
          );
          // Cleanup cannot supersede a custody hold recorded during setup.
          this.assertNotRetained(container.id);
          await boundedDockerCall(this.docker.getContainer(container.id).remove({ force: true }), {
            label: 'container.remove (firewall-fail cleanup)',
            timeoutMs: DOCKER_CALL_TIMEOUTS.remove,
            logger: this.logger,
            containerId: container.id,
          }).catch(() => {});
          throw new Error(
            `Firewall setup failed for ${config.networkPolicyMode} pod — aborting spawn: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
        const logFn = isolationMode ? this.logger.error : this.logger.warn;
        logFn.call(
          this.logger,
          {
            err,
            containerId: container.id,
            networkPolicyMode: config.networkPolicyMode,
            failOpenOverride: isolationMode && failOpen,
          },
          isolationMode
            ? 'Firewall setup failed but AUTOPOD_FAIL_OPEN_FIREWALL=1 — continuing with NO network isolation'
            : 'Failed to apply firewall rules, continuing without network isolation',
        );
      }
    }

    // Observe after firewall setup, never extending the pre-firewall window.
    const recorded = receipts[0];
    if (recorded && scope) {
      const { allocation, engineId } = recorded;
      const id = container.id;
      const network = config.networkName;
      const observed =
        engineId && network && isDockerNativeId(id)
          ? await boundedDockerCall(this.docker.getContainer(id).inspect(), {
              label: 'container.inspect (allocation identity)',
              timeoutMs: DOCKER_CALL_TIMEOUTS.inspect,
              logger: this.logger,
            }).catch(() => null)
          : null;
      const endpoints = observed?.NetworkSettings?.Networks ?? {};
      const bridgeId = network ? endpoints[network]?.NetworkID : undefined;
      if (
        engineId &&
        observed?.Id === id &&
        observed.Config.Labels?.[ALLOCATION_LABEL] === allocation.id &&
        Object.keys(endpoints).length === 1 &&
        isDockerNativeId(bridgeId) &&
        scope.knowsBridge({ engineId, id: bridgeId }) &&
        (await observeDockerEngine(this.docker, this.logger)) === engineId
      ) {
        allocation.owned({
          engineId,
          id,
          bridge: { engineId, id: bridgeId },
          sourceMount:
            config.volumes?.find((volume) => volume.container === '/mnt/worktree')?.host ?? null,
        });
      } else {
        allocation.refuse('unverified', 'container-engine-or-bridge-binding-unavailable');
      }
    }

    return container.id;
  }

  async stop(containerId: string): Promise<void> {
    if (this.managedDatabase) {
      assertDeliveryCleanupResourceAvailable(this.managedDatabase, containerId, 'local');
      assertRetainedCleanupResourceAvailable(this.managedDatabase, containerId);
    }
    if (
      !this.managedDatabase ||
      (!ownsRetainedFinalizationStop(this.managedDatabase, containerId, 'local') &&
        !ownsStalledWorkerStop(this.managedDatabase, containerId) &&
        !ownsInfrastructureRecoveryStop(this.managedDatabase, containerId) &&
        !ownsArtifactChecksStop(this.managedDatabase, containerId))
    )
      this.assertNotRetained(containerId);
    try {
      const container = this.docker.getContainer(containerId);
      await boundedDockerCall(container.stop({ t: 10 }), {
        label: 'container.stop',
        timeoutMs: DOCKER_CALL_TIMEOUTS.stop,
        logger: this.logger,
        containerId,
      });
      this.logger.info({ containerId }, 'Docker container stopped');
    } catch (err: unknown) {
      if (isExpectedDockerError(err, [304, 404])) {
        this.logger.debug({ containerId }, 'Container already stopped or removed');
        return;
      }
      this.logger.error({ containerId, err }, 'Failed to stop Docker container');
      throw err;
    }
  }

  private async ensureImagePresent(image: string): Promise<void> {
    try {
      await boundedDockerCall(this.docker.getImage(image).inspect(), {
        label: 'image.inspect (spawn preflight)',
        timeoutMs: DOCKER_CALL_TIMEOUTS.inspect,
        logger: this.logger,
      });
      return;
    } catch (err: unknown) {
      if (!isExpectedDockerError(err, [404])) throw err;
    }

    if (isLocalAutopodWarmImage(image)) {
      const profileName = warmImageProfileName(image);
      throw new Error(
        `Local Autopod warm image "${image}" is recorded on the profile but is not present in this Docker daemon. Rebuild it with \`ap profile warm ${profileName} --rebuild\`, then resume the pod.`,
      );
    }

    try {
      if (this.imagePuller?.canPull(image)) {
        this.logger.info({ image }, 'Pulling missing image via authenticated image puller');
        await this.imagePuller.pull(image);
        return;
      }

      this.logger.info({ image }, 'Pulling missing Docker image');
      const stream = (await boundedDockerCall(this.docker.pull(image), {
        label: 'image.pull',
        timeoutMs: DOCKER_CALL_TIMEOUTS.pullImage,
        logger: this.logger,
      })) as NodeJS.ReadableStream;
      await boundedDockerCall(
        new Promise<void>((resolve, reject) => {
          this.docker.modem.followProgress(
            stream,
            (followErr: Error | null) => (followErr ? reject(followErr) : resolve()),
            () => {},
          );
        }),
        {
          label: 'image.followProgress',
          timeoutMs: DOCKER_CALL_TIMEOUTS.followProgress,
          logger: this.logger,
        },
      );
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(`Failed to pull Docker image "${image}": ${detail}`);
    }
  }

  async start(containerId: string, options: ContainerStartOptions = {}): Promise<void> {
    if (this.managedDatabase)
      assertCheckpointResourceNotRetained(this.managedDatabase, containerId);
    this.assertNotRetained(containerId);
    try {
      options.assertCurrent?.();
      const running = await this.isContainerListedAsRunning(containerId);
      this.assertNotRetained(containerId);
      options.assertCurrent?.();
      if (running) {
        this.logger.debug({ containerId }, 'Container already running');
        return;
      }

      const container = this.docker.getContainer(containerId);
      await boundedDockerCall(container.start(), {
        label: 'container.start',
        timeoutMs: DOCKER_CALL_TIMEOUTS.start,
        logger: this.logger,
        containerId,
      });
      this.logger.info({ containerId }, 'Docker container started');
    } catch (err: unknown) {
      if (isExpectedDockerError(err, [304])) {
        this.logger.debug({ containerId }, 'Container already running');
        return;
      }
      this.logger.error({ containerId, err }, 'Failed to start Docker container');
      throw err;
    }
  }

  async kill(containerId: string): Promise<void> {
    if (this.managedDatabase)
      assertCheckpointResourceNotRetained(this.managedDatabase, containerId);
    this.assertNotRetained(containerId);
    try {
      const container = this.docker.getContainer(containerId);
      try {
        await boundedDockerCall(container.stop({ t: 10 }), {
          label: 'container.stop (kill)',
          timeoutMs: DOCKER_CALL_TIMEOUTS.stop,
          logger: this.logger,
          containerId,
        });
      } catch (err: unknown) {
        if (err instanceof DockerCallTimeoutError) {
          // Stop hung but force-remove can still succeed. Falling through is
          // the whole point of bounding cleanup paths.
          this.logger.warn(
            { containerId },
            'Stop timed out during kill — proceeding to force-remove',
          );
        } else if (!isExpectedDockerError(err, [304, 404])) {
          // Preserve original semantics: an unexpected stop error skips
          // remove and propagates. Callers that rely on this contract see
          // the same behaviour they always have.
          throw err;
        }
      }
      try {
        this.assertNotRetained(containerId);
        await boundedDockerCall(container.remove({ force: true }), {
          label: 'container.remove (kill)',
          timeoutMs: DOCKER_CALL_TIMEOUTS.remove,
          logger: this.logger,
          containerId,
        });
      } catch (err: unknown) {
        if (err instanceof DockerCallTimeoutError) {
          if (await this.containerRemovedAfterTimeout(container, containerId)) {
            this.logger.warn(
              { containerId },
              'Remove timed out during kill but follow-up inspect confirmed container is gone',
            );
            return;
          }
          this.logger.error(
            { containerId },
            'Remove timed out during kill — container may leak (daemon wedged)',
          );
          throw err;
        }
        // Swallow "not found" — container may already be removed
        if (!isExpectedDockerError(err, [404])) {
          throw err;
        }
      }
      this.logger.info({ containerId }, 'Docker container killed');
    } catch (err: unknown) {
      if (isExpectedDockerError(err, [404])) {
        this.logger.debug({ containerId }, 'Container already gone, nothing to kill');
        return;
      }
      this.logger.error({ containerId, err }, 'Failed to kill Docker container');
      throw err;
    }
  }

  async writeFile(
    containerId: string,
    filePath: string,
    content: string | Buffer,
    options?: FileWriteOptions,
  ): Promise<void> {
    this.assertNotRetained(containerId);
    options?.assertCurrent?.();
    const container = this.docker.getContainer(containerId);

    // Build a tar archive with the single file, including parent directory entries.
    // uid/gid 1000 = autopod user — without this Docker extracts as root and the
    // process can't create new files in those directories (config updates, pod state).
    //
    // Exception: skip top-level system dirs (/tmp, /etc, ...). They already exist
    // in the base image with carefully chosen permissions (e.g. /tmp is 1777
    // sticky). Re-emitting them as autopod:1000 mode 0755 strips the sticky bit
    // and world-writable permission. Combined with CapDrop=ALL (which removes
    // CAP_DAC_OVERRIDE), root inside the container can no longer write to /tmp,
    // breaking the firewall script that runs as root.
    const pack = tar.pack();
    const normalizedPath = filePath.startsWith('/') ? filePath.slice(1) : filePath;
    const parts = normalizedPath.split('/');
    // Add each intermediate directory as an explicit entry so they're owned by autopod
    for (let i = 1; !options?.preserveParentModes && i < parts.length; i++) {
      // Top-level system dir — leave it alone (see comment above).
      const firstPart = parts[0];
      if (i === 1 && firstPart !== undefined && SYSTEM_TOP_LEVEL_DIRS.has(firstPart)) continue;
      const dirPath = parts.slice(0, i).join('/');
      pack.entry({ name: dirPath, type: 'directory', uid: 1000, gid: 1000, mode: 0o755 });
    }
    // The mode is set by the extraction itself, so a protected file is never briefly readable.
    pack.entry(
      { name: normalizedPath, type: 'file', uid: 1000, gid: 1000, mode: options?.mode ?? 0o644 },
      content,
    );
    pack.finalize();

    // Collect tar into a Buffer — dockerode putArchive expects a stream or buffer
    const chunks: Buffer[] = [];
    await new Promise<void>((resolve, reject) => {
      pack.on('data', (chunk) => {
        if (!Buffer.isBuffer(chunk)) {
          pack.destroy(new Error('archive-nonbinary-chunk'));
          return;
        }
        chunks.push(chunk);
      });
      pack.on('end', resolve);
      pack.on('error', reject);
    });
    const tarBuffer = Buffer.concat(chunks);

    options?.assertCurrent?.();
    try {
      await boundedDockerCall(container.putArchive(tarBuffer, { path: '/' }), {
        label: 'container.putArchive',
        timeoutMs: options?.timeoutMs ?? DOCKER_CALL_TIMEOUTS.putArchive,
        logger: this.logger,
        containerId,
      });
      options?.assertCurrent?.();
    } catch (error) {
      options?.assertCurrent?.();
      throw error;
    }
    this.logger.debug({ containerId, filePath }, 'File written to container');
  }

  async readFile(containerId: string, filePath: string): Promise<string> {
    const buf = await this.readFileBinary(containerId, filePath);
    return buf.toString('utf-8');
  }

  async readFileBinary(containerId: string, filePath: string): Promise<Buffer> {
    this.assertNotRetained(containerId);
    const container = this.docker.getContainer(containerId);

    // getArchive returns a tar stream of the file/directory at the given path
    const archiveStream = await boundedDockerCall(container.getArchive({ path: filePath }), {
      label: 'container.getArchive (readFileBinary)',
      timeoutMs: DOCKER_CALL_TIMEOUTS.getArchive,
      logger: this.logger,
      containerId,
    });

    // Extract the single file from the tar archive
    const extract = tar.extract();
    const chunks: Buffer[] = [];

    return new Promise<Buffer>((resolve, reject) => {
      extract.on('entry', (_header, stream, next) => {
        stream.on('data', (chunk) => {
          if (!Buffer.isBuffer(chunk)) {
            stream.destroy(new Error('archive-nonbinary-chunk'));
            return;
          }
          chunks.push(chunk);
        });
        stream.on('end', next);
        stream.on('error', reject);
      });
      extract.on('finish', () => {
        resolve(Buffer.concat(chunks));
      });
      extract.on('error', reject);

      (archiveStream as NodeJS.ReadableStream).pipe(extract);
    });
  }

  async exportPathArchive(
    containerId: string,
    containerPath: string,
    hostFile: string,
    options: { maxBytes: number; timeoutMs: number },
  ): Promise<{ bytes: number; sha256: string }> {
    this.assertNotRetained(containerId);
    const deadline = Date.now() + options.timeoutMs;
    const archive = (await boundedDockerCall(
      this.docker.getContainer(containerId).getArchive({ path: containerPath }),
      {
        label: 'container.getArchive (exportPathArchive)',
        timeoutMs: Math.min(DOCKER_CALL_TIMEOUTS.getArchive, options.timeoutMs),
        logger: this.logger,
        containerId,
      },
    )) as NodeJS.ReadableStream & { destroy?(error?: Error): void };
    const hash = createHash('sha256');
    let bytes = 0;
    const limiter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        bytes += chunk.length;
        if (bytes > options.maxBytes) {
          callback(new Error('Archive exceeds its byte limit'));
          return;
        }
        hash.update(chunk);
        callback(null, chunk);
      },
    });
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(new Error('Archive export timed out')),
      Math.max(0, deadline - Date.now()),
    );
    timer.unref?.();
    try {
      await pipeline(archive, limiter, createWriteStream(hostFile, { mode: 0o600 }), {
        signal: controller.signal,
      });
    } catch (error) {
      archive.destroy?.();
      throw controller.signal.aborted ? new Error('Archive export timed out') : error;
    } finally {
      clearTimeout(timer);
    }
    return { bytes, sha256: hash.digest('hex') };
  }

  async importPathArchive(
    containerId: string,
    hostFile: string,
    containerDir: string,
    options: { timeoutMs: number },
  ): Promise<void> {
    this.assertNotRetained(containerId);
    const source = createReadStream(hostFile);
    try {
      await boundedDockerCall(
        this.docker.getContainer(containerId).putArchive(source, { path: containerDir }),
        {
          label: 'container.putArchive (importPathArchive)',
          timeoutMs: options.timeoutMs,
          logger: this.logger,
          containerId,
        },
      );
    } finally {
      source.destroy();
    }
  }

  async extractManagedOutput(
    containerId: string,
    staging: string,
    output: ArtifactOutput,
  ): Promise<void> {
    this.assertNotRetained(containerId);
    const archive = await boundedDockerCall(
      this.docker.getContainer(containerId).getArchive({ path: '/output' }),
      {
        label: 'managed-output',
        timeoutMs: DOCKER_CALL_TIMEOUTS.getArchive,
        logger: this.logger,
        containerId,
      },
    );
    await extractManagedDockerOutput(archive, staging, output);
  }

  async extractDirectoryFromContainer(
    containerId: string,
    containerPath: string,
    hostPath: string,
    excludes?: string[],
    options?: DirectoryExtractionOptions,
  ): Promise<void> {
    if (
      !this.managedDatabase ||
      (!ownsStalledWorkerArchive(this.managedDatabase, containerId, containerPath) &&
        !ownsArtifactChecksArchive(this.managedDatabase, containerId, containerPath))
    )
      this.assertNotRetained(containerId);
    assertDirectoryExtractionCurrent(options);
    const container = this.docker.getContainer(containerId);
    // getArchive works on stopped containers — safe to call after container exits
    const archiveStream = await boundedDockerCall(container.getArchive({ path: containerPath }), {
      label: 'container.getArchive (extractDirectoryFromContainer)',
      timeoutMs: DOCKER_CALL_TIMEOUTS.getArchive,
      logger: this.logger,
      containerId,
    });

    assertDirectoryExtractionCurrent(options);
    if (this.managedDatabase) {
      assertRetainedCleanupResourceAvailable(this.managedDatabase, containerId);
      assertRetainedCleanupPathAvailable(this.managedDatabase, hostPath);
    }
    mkdirSync(hostPath, { recursive: true });
    if (!options) removeStaleSyncStagingDirs(hostPath);
    const stagingBase = `.autopod-extract-${process.pid}-${Date.now()}`;
    // A late collector must never write into the current recovery directory,
    // or remove staging that belongs to another in-flight extraction.
    const stagingPath = options
      ? mkdtempSync(join(dirname(hostPath), '.autopod-owned-extract-'))
      : join(hostPath, stagingBase);
    mkdirSync(stagingPath, { recursive: true });

    // Tar entries are prefixed with the basename of containerPath (e.g. "workspace/")
    const prefix = `${basename(containerPath)}/`;
    const extract = tar.extract();
    const pendingHardlinks: Array<{ fullPath: string; targetPath: string }> = [];
    const directoryModes: Array<{ fullPath: string; mode: number }> = [];
    let rootMode: number | undefined;

    try {
      await new Promise<void>((resolve, reject) => {
        extract.on('entry', (header, stream, next) => {
          const rel = archiveEntryRelativePath(header.name, prefix);

          if (!rel) {
            if (header.type === 'directory' && typeof header.mode === 'number')
              rootMode = header.mode & 0o777;
            // Root directory entry itself — skip
            stream.resume();
            stream.on('end', next);
            return;
          }

          if (isExcludedPath(rel, excludes)) {
            stream.resume();
            stream.on('end', next);
            return;
          }

          const fullPath = join(stagingPath, rel);

          if (header.type === 'directory') {
            mkdirSync(fullPath, { recursive: true });
            directoryModes.push({ fullPath, mode: (header.mode ?? 0o755) & 0o777 });
            stream.resume();
            stream.on('end', next);
          } else if (header.type === 'symlink') {
            mkdirSync(dirname(fullPath), { recursive: true });
            symlinkSync(header.linkname ?? '', fullPath);
            stream.resume();
            stream.on('end', next);
          } else if (header.type === 'link') {
            mkdirSync(dirname(fullPath), { recursive: true });
            const targetRel = archiveEntryRelativePath(header.linkname ?? '', prefix);
            const targetPath = join(stagingPath, targetRel);
            if (pathExists(targetPath)) {
              linkSync(targetPath, fullPath);
            } else {
              pendingHardlinks.push({ fullPath, targetPath });
            }
            stream.resume();
            stream.on('end', next);
          } else {
            mkdirSync(dirname(fullPath), { recursive: true });
            const chunks: Buffer[] = [];
            stream.on('data', (chunk) => {
              if (!Buffer.isBuffer(chunk)) {
                stream.destroy(new Error('archive-nonbinary-chunk'));
                return;
              }
              chunks.push(chunk);
            });
            stream.on('end', () => {
              try {
                writeFileSync(fullPath, Buffer.concat(chunks));
                // Retain ordinary permission/executable bits, never setuid/setgid/sticky.
                chmodSync(fullPath, (header.mode ?? 0o644) & 0o777);
                next();
              } catch (err) {
                reject(err);
              }
            });
            stream.on('error', reject);
          }
        });
        extract.on('finish', () => {
          try {
            for (const { fullPath, targetPath } of pendingHardlinks) {
              if (!pathExists(targetPath)) {
                this.logger.warn(
                  { fullPath, targetPath },
                  'Skipping archive hardlink with missing target',
                );
                continue;
              }
              linkSync(targetPath, fullPath);
            }
            resolve();
          } catch (err) {
            reject(err);
          }
        });
        extract.on('error', reject);
        (archiveStream as NodeJS.ReadableStream).pipe(extract);
      });

      assertDirectoryExtractionCurrent(options);
      for (const entry of directoryModes.sort((a, b) => b.fullPath.length - a.fullPath.length))
        chmodSync(entry.fullPath, entry.mode);
      mirrorStagedDirectory(stagingPath, hostPath, excludes, options ? undefined : stagingBase);
      if (options?.preserveRootMode && rootMode !== undefined) chmodSync(hostPath, rootMode);
    } finally {
      rmSync(stagingPath, { recursive: true, force: true });
    }
  }

  async getResourceKey(containerId: string): Promise<string> {
    const [engine, container] = await Promise.all([
      boundedDockerCall(this.docker.info(), {
        label: 'docker.info (source namespace)',
        timeoutMs: DOCKER_CALL_TIMEOUTS.inspect,
        logger: this.logger,
        containerId,
      }),
      boundedDockerCall(this.docker.getContainer(containerId).inspect(), {
        label: 'container.inspect (source namespace)',
        timeoutMs: DOCKER_CALL_TIMEOUTS.inspect,
        logger: this.logger,
        containerId,
      }),
    ]);
    if (!engine.ID || !/^[a-f0-9]{64}$/.test(containerId) || container.Id !== containerId)
      throw new AutopodError(
        'Exact Docker engine/resource identity unavailable',
        'CONTAINER_RESOURCE_IDENTITY_UNAVAILABLE',
        409,
      );
    return JSON.stringify(['docker', engine.ID, container.Id]);
  }

  async isPodExecutionStopped(podId: string, containerId: string | null): Promise<boolean> {
    if (!/^[A-Za-z0-9_-]+$/.test(podId) || (containerId && !/^[a-f0-9]{64}$/.test(containerId)))
      return false;
    const queries = [
      { label: [`com.autopod.pod-id=${podId}`] },
      // Older Docker pods have a deterministic name but no pod ownership label.
      { name: [`^/autopod-${podId}$`] },
      ...(containerId ? [{ id: [containerId] }] : []),
    ];
    const observations = await Promise.all(
      queries.map((filters) =>
        boundedDockerCall(this.docker.listContainers({ all: true, filters }), {
          label: 'list containers (failure closeout)',
          timeoutMs: DOCKER_CALL_TIMEOUTS.inspect,
          logger: this.logger,
          containerId: containerId ?? undefined,
        }),
      ),
    );
    return observations
      .flat()
      .every((entry) => ['exited', 'dead', 'created'].includes(entry.State));
  }

  async observeFinalizationResource(
    containerId: string,
  ): Promise<{ resourceKey: string; status: 'running' | 'stopped' | 'deleted' }> {
    const engine = await boundedDockerCall(this.docker.info(), {
      label: 'docker.info (finalization observation)',
      timeoutMs: DOCKER_CALL_TIMEOUTS.inspect,
      logger: this.logger,
      containerId,
    });
    const identityUnavailable = () =>
      new AutopodError(
        'Exact Docker engine/resource identity unavailable',
        'CONTAINER_RESOURCE_IDENTITY_UNAVAILABLE',
        409,
      );
    if (!engine.ID || !/^[a-f0-9]{64}$/.test(containerId)) throw identityUnavailable();
    const resourceKey = JSON.stringify(['docker', engine.ID, containerId]);
    let info: Awaited<ReturnType<Dockerode.Container['inspect']>>;
    try {
      info = await boundedDockerCall(this.docker.getContainer(containerId).inspect(), {
        label: 'container.inspect (finalization observation)',
        timeoutMs: DOCKER_CALL_TIMEOUTS.inspect,
        logger: this.logger,
        containerId,
      });
    } catch (error) {
      // Only the engine's exact "no such container" answer is absence; timeouts and
      // other failures remain unknown and fail closed.
      if ((error as { statusCode?: number }).statusCode === 404)
        return { resourceKey, status: 'deleted' };
      throw error;
    }
    if (info.Id !== containerId) throw identityUnavailable();
    return { resourceKey, status: info.State.Running ? 'running' : 'stopped' };
  }

  async getExecutionMetadata(containerId: string): Promise<ContainerExecutionMetadata> {
    const info = await boundedDockerCall(this.docker.getContainer(containerId).inspect(), {
      label: 'container.inspect (execution metadata)',
      timeoutMs: DOCKER_CALL_TIMEOUTS.inspect,
      logger: this.logger,
      containerId,
    });
    return {
      ...(typeof info.Id === 'string' ? { containerId: info.Id } : {}),
      workspaceStorage: !Array.isArray(info.Mounts)
        ? 'unknown'
        : info.Mounts.some((mount) => {
              const destination = mount.Destination?.replace(/\/+$/, '') || '/';
              return (
                destination === '/' ||
                destination === '/workspace' ||
                destination.startsWith('/workspace/')
              );
            })
          ? 'mounted'
          : 'container',
      ...(typeof info.Config?.Labels?.['com.autopod.pod-id'] === 'string'
        ? { podId: info.Config.Labels['com.autopod.pod-id'] }
        : {}),
      ...(typeof info.Config?.Labels?.['com.autopod.resource-identity'] === 'string'
        ? { resourceIdentity: info.Config.Labels['com.autopod.resource-identity'] }
        : {}),
      imageDigest: /^sha256:[a-f0-9]{64}$/.test(info.Image) ? info.Image : null,
      memoryLimitBytes:
        (info.HostConfig?.Memory ?? 0) > 0 ? (info.HostConfig?.Memory ?? null) : null,
      cpuLimit:
        (info.HostConfig?.NanoCpus ?? 0) > 0 ? (info.HostConfig?.NanoCpus ?? 0) / 1e9 : null,
      networkMode: info.HostConfig?.NetworkMode ?? null,
    };
  }

  async getStatus(
    containerId: string,
    mode?: 'managed-exit',
  ): Promise<'running' | 'stopped' | 'unknown'> {
    try {
      const container = this.docker.getContainer(containerId);
      const info = await boundedDockerCall(container.inspect(), {
        label: 'container.inspect (getStatus)',
        timeoutMs: DOCKER_CALL_TIMEOUTS.inspect,
        logger: this.logger,
        containerId,
      });
      if (info.State.Running) return 'running';
      // A never-started container is stopped for fleet status but not proof of worker exit.
      return mode === 'managed-exit' && !['exited', 'dead'].includes(info.State.Status)
        ? 'unknown'
        : 'stopped';
    } catch {
      // Includes DockerCallTimeoutError — a wedged daemon looks the same as
      // "container gone" for status-polling purposes; both yield 'unknown'.
      return 'unknown';
    }
  }

  async execInContainer(
    containerId: string,
    command: string[],
    options?: ExecOptions,
  ): Promise<ExecResult> {
    this.assertNotRetained(containerId);
    const container = this.docker.getContainer(containerId);
    const safeCommand = command.map((a) => (a.length > 1024 ? `<arg: ${a.length} bytes>` : a));

    const envList = options?.env
      ? Object.entries(options.env).map(([k, v]) => `${k}=${v}`)
      : undefined;

    const pidPath = options?.superviseDockerTest
      ? `/tmp/.autopod-validation-test-${randomUUID()}.pid`
      : undefined;
    const execCreateOptions: Dockerode.ExecCreateOptions = {
      Cmd: pidPath
        ? [
            'setsid',
            '-w',
            'sh',
            '-c',
            'umask 077; IFS= read -r stat < "/proc/$$/stat" || exit 125; ' +
              `rest=\${stat##*) }; start=$(set -- $rest; printf "%s" "\${20}"); ` +
              'printf "%s %s\\n" "$$" "$start" > "$1" || exit 125; shift; exec "$@"',
            'autopod-validation-test',
            pidPath,
            ...command,
          ]
        : command,
      AttachStdout: true,
      AttachStderr: true,
      ...(options?.cwd ? { WorkingDir: options.cwd } : {}),
      ...(options?.user ? { User: options.user } : {}),
      ...(envList ? { Env: envList } : {}),
    };

    options?.assertCurrent?.();
    const exec = await boundedDockerCall(container.exec(execCreateOptions), {
      label: 'container.exec (execInContainer)',
      timeoutMs: DOCKER_CALL_TIMEOUTS.exec,
      logger: this.logger,
      containerId,
    });
    options?.assertCurrent?.();
    this.assertNotRetained(containerId);
    let stream: NodeJS.ReadableStream;
    try {
      stream = await boundedDockerCall(exec.start({ hijack: true, stdin: false }), {
        label: 'exec.start (execInContainer)',
        timeoutMs: DOCKER_CALL_TIMEOUTS.execStart,
        logger: this.logger,
        containerId,
      });
    } catch (error) {
      if (!pidPath) throw error;
      throw unverifiedExecExit(error);
    }

    let output: Awaited<ReturnType<typeof collectDemuxedOutput>>;
    try {
      output = await collectDemuxedOutput(
        stream,
        this.docker,
        options?.timeout,
        options?.maxOutputBytes,
      );
    } catch (err) {
      if (!pidPath) throw err;
      if (!(err instanceof ExecInterruptedError) || err.execution?.cause !== 'timeout')
        throw unverifiedExecExit(err);
      const timeout = err.execution;
      let cleanup: NonNullable<ExecInterruptedError['execution']>['cleanup'] = 'unverified';
      let observedExitCode: number | undefined;
      try {
        options?.assertCurrent?.();
        const inspect = async () => {
          const result = await boundedDockerCall(exec.inspect(), {
            label: 'exec.inspect (validation timeout)',
            timeoutMs: DOCKER_CALL_TIMEOUTS.execInspect,
            logger: this.logger,
            containerId,
          });
          if (result.ContainerID !== containerId || result.ID !== exec.id)
            throw new Error('Validation exec ownership could not be verified');
          return result;
        };
        if (!/^[a-f0-9]{64}$/.test(containerId) || !/^[a-f0-9]{64}$/.test(exec.id))
          throw new Error('Exact Docker validation exec identity unavailable');
        const before = await inspect();
        if (before.Running === true) {
          const terminated = await this.execInContainer(
            containerId,
            ['sh', '-c', terminateStreamingProcessGroupScript(pidPath, true)],
            {
              assertCurrent: options?.assertCurrent,
              timeout: STREAMING_TERMINATION_TIMEOUT_MS,
              requireObservedExit: true,
              ...(options?.user ? { user: options.user } : {}),
            },
          );
          if (terminated.exitCode !== 0) cleanup = 'failed';
          const after = await this.observeBufferedExecEnd(exec, containerId, true);
          // Record positive command-exit evidence, but a /proc sweep cannot
          // prove an already-detached orphan was not writing this checkout.
          if (after.observed) observedExitCode = after.exitCode;
        } else if (before.Running === false && isObservedExitCode(before.ExitCode)) {
          // A stopped leader alone gives no proof about its descendants.
          observedExitCode = before.ExitCode;
        }
      } catch (cleanupError) {
        this.logger.warn(
          { err: cleanupError, containerId, execId: exec.id },
          'Could not verify Docker validation timeout cleanup',
        );
      }
      throw Object.assign(new ExecInterruptedError({ ...timeout, cleanup, observedExitCode }), {
        partialOutput: (err as { partialOutput?: string }).partialOutput ?? '',
      });
    }
    const { stdout, stderr } = output;

    let end: BufferedExecEnd;
    try {
      end = await this.observeBufferedExecEnd(exec, containerId, Boolean(pidPath));
    } catch (err: unknown) {
      if (!options?.requireObservedExit && !pidPath) throw err;
      throw new AutopodError(
        `Buffered Docker exec ${exec.id} termination could not be observed: ${err instanceof Error ? err.message : String(err)}`,
        'EXEC_EXIT_UNVERIFIED',
        409,
      );
    }

    let exitCode: number;
    if (end.observed) {
      exitCode = end.exitCode;
    } else {
      // A success code authorizes callers such as verified process-group kill.
      // Never manufacture that success while the exit is unobserved; strict
      // callers get the raw end status instead of a synthetic failure.
      const status = JSON.stringify(end.evidence);
      if (options?.requireObservedExit || pidPath)
        throw new AutopodError(
          `Buffered Docker exec ${exec.id} has no observed stopped exit: ${status}`,
          'EXEC_EXIT_UNVERIFIED',
          409,
        );
      this.logger.warn(
        { containerId, command: safeCommand, execEnd: end.evidence },
        end.evidence.inspectError === 'timeout'
          ? 'exec.inspect timed out — assuming exit code 1'
          : 'exec exit not observed after stream end — assuming exit code 1',
      );
      exitCode = 1;
    }

    this.logger.debug({ containerId, command: safeCommand, exitCode }, 'Exec completed');
    return { stdout, stderr, exitCode };
  }

  /**
   * Docker can end the hijacked attach stream before it records the exec's exit:
   * inspect still reports `Running: true` with no ExitCode. Re-inspect for a
   * bounded interval rather than reading that window as a failed command (#665).
   * Non-timeout inspect errors propagate; the caller decides how to classify them.
   */
  private async observeBufferedExecEnd(
    exec: Dockerode.Exec,
    containerId: string,
    exact = false,
  ): Promise<BufferedExecEnd> {
    let lastInspection: BufferedExecEndEvidence['lastInspection'] = null;
    for (let attempt = 1; ; attempt++) {
      let inspection: Dockerode.ExecInspectInfo;
      try {
        inspection = await boundedDockerCall(exec.inspect(), {
          label: 'exec.inspect (execInContainer)',
          timeoutMs: DOCKER_CALL_TIMEOUTS.execInspect,
          logger: this.logger,
          containerId,
        });
      } catch (err) {
        if (!(err instanceof DockerCallTimeoutError)) throw err;
        return {
          observed: false,
          evidence: {
            execId: exec.id,
            streamEnded: true,
            inspections: attempt,
            inspectError: 'timeout',
            lastInspection,
          },
        };
      }
      if (exact && (inspection.ContainerID !== containerId || inspection.ID !== exec.id))
        throw unverifiedExecExit();
      if (inspection.Running === false && isObservedExitCode(inspection.ExitCode))
        return { observed: true, exitCode: inspection.ExitCode };
      lastInspection = {
        Running: inspection.Running ?? null,
        ExitCode: (inspection.ExitCode as unknown) ?? null,
        Pid: inspection.Pid ?? null,
      };
      // Only a still-running exec can be the stream-end race; any other
      // unobserved state will not improve by waiting.
      if (inspection.Running !== true || attempt > EXEC_EXIT_INSPECT_RETRIES)
        return {
          observed: false,
          evidence: { execId: exec.id, streamEnded: true, inspections: attempt, lastInspection },
        };
      await new Promise((settle) => setTimeout(settle, EXEC_EXIT_INSPECT_INTERVAL_MS));
    }
  }

  async execStreaming(
    containerId: string,
    command: string[],
    options?: ExecOptions,
  ): Promise<StreamingExecResult> {
    this.assertNotRetained(containerId);
    const container = this.docker.getContainer(containerId);
    const safeCommand = command.map((a) => (a.length > 1024 ? `<arg: ${a.length} bytes>` : a));

    const envList = options?.env
      ? Object.entries(options.env).map(([k, v]) => `${k}=${v}`)
      : undefined;

    const pidPath = `/tmp/.autopod-stream-exec-${randomUUID()}.pid`;
    const wrappedCommand = [
      'setsid',
      '-w',
      'sh',
      '-c',
      `umask 077; echo $$ > ${pidPath}; exec "$@"`,
      'autopod-stream-exec',
      ...command,
    ];
    options?.assertCurrent?.();
    const exec = await boundedDockerCall(
      container.exec({
        Cmd: wrappedCommand,
        AttachStdin: options?.stdin === true,
        AttachStdout: true,
        AttachStderr: true,
        ...(options?.cwd ? { WorkingDir: options.cwd } : {}),
        ...(envList ? { Env: envList } : {}),
      }),
      {
        label: 'container.exec (execStreaming)',
        timeoutMs: DOCKER_CALL_TIMEOUTS.exec,
        logger: this.logger,
        containerId,
      },
    );

    if (options?.onProcessCreated) {
      if (!exec.id) throw new Error('Docker did not return a recoverable exec identity');
      options.onProcessCreated({ backend: 'docker', containerId, execId: exec.id, pidPath });
    }
    const ownsObservation = options?.isDockerWorkerObservationCurrent;
    let intentionallyStopped = false;
    let observedUnexpectedExit = false;
    const isObservationCurrent = () => !intentionallyStopped && ownsObservation?.() === true;
    const baseline = ownsObservation
      ? await this.sampleWorkerMemory(containerId, container, isObservationCurrent)
      : undefined;
    const attachStdin = options?.stdin === true;
    options?.assertCurrent?.();
    const muxStream = await boundedDockerCall(exec.start({ hijack: true, stdin: attachStdin }), {
      label: 'exec.start (execStreaming)',
      timeoutMs: DOCKER_CALL_TIMEOUTS.execStart,
      logger: this.logger,
      containerId,
    });

    try {
      options?.onProcessStarted?.({ backend: 'docker', containerId, execId: exec.id, pidPath });
    } catch (error) {
      try {
        await this.terminateRecordedExec({
          backend: 'docker',
          containerId,
          execId: exec.id,
          pidPath,
        });
      } finally {
        muxStream.destroy();
      }
      throw error;
    }

    const stdoutStream = new PassThrough();
    const stderrStream = new PassThrough();
    const stdoutWriter = createGuardedDemuxWriter(stdoutStream, 'stdout', {
      containerId,
      command: safeCommand,
      logger: this.logger,
    });
    const stderrWriter = createGuardedDemuxWriter(stderrStream, 'stderr', {
      containerId,
      command: safeCommand,
      logger: this.logger,
    });

    // Demux the Docker multiplexed stream into separate stdout/stderr
    this.docker.modem.demuxStream(muxStream, stdoutWriter, stderrWriter);

    // When the mux stream ends, close both output streams
    (muxStream as NodeJS.ReadableStream & { on: (...args: unknown[]) => unknown }).on('end', () => {
      stdoutWriter.end();
      stderrWriter.end();
      stdoutStream.end();
      stderrStream.end();
    });
    (muxStream as NodeJS.ReadableStream & { on: (...args: unknown[]) => unknown }).on(
      'error',
      (err: Error) => {
        stdoutWriter.destroy(err);
        stderrWriter.destroy(err);
        stdoutStream.destroy(err);
        stderrStream.destroy(err);
      },
    );

    // A closed transport triggers inspection, not proof of process exit. Keep
    // missing/failed inspection distinct from an observed nonzero exit.
    const containerIdForLog = containerId;
    const logger = this.logger;
    const exitCode = new Promise<number>((resolve, reject) => {
      let resolved = false;
      const checkExit = async () => {
        if (resolved) return;
        resolved = true;
        try {
          // A locally destroyed transport (verified kill, forced close) can be
          // observed before Docker records the exit. Re-inspect for a bounded
          // interval; only a stopped exec with an exit code resolves.
          for (let attempt = 0; ; attempt++) {
            const inspection = await boundedDockerCall(exec.inspect(), {
              label: 'exec.inspect (execStreaming)',
              timeoutMs: DOCKER_CALL_TIMEOUTS.execInspect,
              logger,
              containerId: containerIdForLog,
            });
            if (inspection.Running === false && isObservedExitCode(inspection.ExitCode)) {
              observedUnexpectedExit =
                Boolean(exec.id) &&
                inspection.ExitCode !== 0 &&
                inspection.ID === exec.id &&
                inspection.ContainerID === containerId;
              resolve(inspection.ExitCode);
              return;
            }
            if (inspection.Running !== true || attempt >= EXEC_EXIT_INSPECT_RETRIES) {
              reject(unverifiedExecExit());
              return;
            }
            await new Promise((settle) => setTimeout(settle, EXEC_EXIT_INSPECT_INTERVAL_MS));
          }
        } catch {
          reject(unverifiedExecExit());
        }
      };

      const mux = muxStream as NodeJS.ReadableStream & { on: (...args: unknown[]) => unknown };
      mux.on('end', checkExit);
      mux.on('error', checkExit);
      // destroy() emits 'close' but not 'end' — must handle this too
      mux.on('close', checkExit);
    });

    // Consumers can drain stdout before awaiting exit; retain rejection without
    // creating an unhandled rejection during that interval. Awaiting still rejects.
    void exitCode.catch(() => {});

    // Concurrent callers (abort plus a runtime's forced termination) share one
    // in-flight termination instead of racing on the PID file.
    let killing: Promise<void> | undefined;
    const kill = (): Promise<void> => {
      intentionallyStopped = true;
      killing ??= terminate().finally(() => {
        killing = undefined;
      });
      return killing;
    };
    const terminate = async () => {
      try {
        const termination = await this.execInContainer(
          containerId,
          ['sh', '-c', terminateStreamingProcessGroupScript(pidPath)],
          {
            timeout: STREAMING_TERMINATION_TIMEOUT_MS,
          },
        );
        if (termination.exitCode !== 0) {
          throw new Error(
            `Remote streaming exec termination was not verified (exit ${termination.exitCode})`,
          );
        }
      } finally {
        const destroyable = muxStream as NodeJS.ReadableStream & { destroy?: () => void };
        if (typeof destroyable.destroy === 'function') {
          destroyable.destroy();
        }
        stdoutStream.destroy();
        stderrStream.destroy();
      }
    };

    this.logger.info({ containerId, command: safeCommand }, 'Streaming exec started');

    let observation: Promise<DockerWorkerExitEvidence | undefined> | undefined;
    const observeUnexpectedExit = async () => {
      if (!baseline || !observedUnexpectedExit || intentionallyStopped) return;
      observation ??= this.sampleWorkerMemory(
        containerId,
        container,
        isObservationCurrent,
        baseline.incarnation,
      )
        .then((sample) => {
          if (
            !sample ||
            sample.cgroup !== baseline.cgroup ||
            sample.oomKills < baseline.oomKills ||
            !isObservationCurrent()
          )
            return;
          return {
            oomKillDelta: sample.oomKills - baseline.oomKills,
            allocatedMemoryBytes: sample.allocatedMemoryBytes,
            lifetimePeakBytes: sample.lifetimePeakBytes,
          };
        })
        .catch(() => undefined);
      const evidence = await observation;
      return isObservationCurrent() ? evidence : undefined;
    };
    return {
      stdout: stdoutStream,
      stderr: stderrStream,
      ...(attachStdin && { stdin: muxStream as unknown as Writable }),
      exitCode,
      kill,
      ...(ownsObservation && { observeUnexpectedExit }),
    };
  }

  private async sampleWorkerMemory(
    containerId: string,
    container: Dockerode.Container,
    isCurrent: () => boolean,
    expectedIncarnation?: string,
  ): Promise<WorkerMemorySample | undefined> {
    if (!isDockerNativeId(containerId)) return;
    const deadline = AbortSignal.timeout(DOCKER_WORKER_MEMORY_TIMEOUT_MS);
    const assertCurrent = () => {
      deadline.throwIfAborted();
      if (!isCurrent()) throw new Error('Worker memory observation superseded');
      if (this.managedDatabase) {
        assertDeliveryCleanupResourceAvailable(this.managedDatabase, containerId, 'local');
        assertCheckpointResourceNotRetained(this.managedDatabase, containerId);
      }
    };
    const inspectRunning = async () => {
      assertCurrent();
      const info = await container.inspect();
      assertCurrent();
      const state = info.State;
      const hostConfig: Dockerode.HostConfig & { CgroupnsMode?: string } = info.HostConfig;
      if (
        info.Id !== containerId ||
        state.Running !== true ||
        state.Paused ||
        state.Restarting ||
        !(state.Pid > 0) ||
        !state.StartedAt ||
        hostConfig?.CgroupnsMode === 'host'
      )
        return;
      return `${state.Pid}:${state.StartedAt}`;
    };
    const sample = async () => {
      const incarnation = await inspectRunning();
      if (
        !incarnation ||
        (expectedIncarnation !== undefined && incarnation !== expectedIncarnation)
      )
        return;
      assertCurrent();
      const probe = await container.exec({
        Cmd: ['/bin/sh', '-c', DOCKER_WORKER_MEMORY_PROBE],
        AttachStdout: true,
        AttachStderr: true,
      });
      if (!probe.id) return;
      assertCurrent();
      const stream = await probe.start({ hijack: true, stdin: false });
      let stdout: string;
      try {
        assertCurrent();
        ({ stdout } = await collectDemuxedOutput(
          stream,
          this.docker,
          DOCKER_WORKER_MEMORY_TIMEOUT_MS,
          256,
        ));
      } finally {
        stream.destroy();
      }
      // The attach stream may end before Docker publishes the exec exit.
      // Keep the entire poll within the same probe deadline.
      while (true) {
        assertCurrent();
        const exit = await probe.inspect();
        if (exit.ID !== probe.id || exit.ContainerID !== containerId) return;
        if (exit.Running === false && exit.ExitCode === 0) break;
        if (exit.Running !== true) return;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      if ((await inspectRunning()) !== incarnation) return;
      const match = /^(\d+:\d+) (\d{1,20}) (max|-|\d{1,20}) (-|\d{1,20})\n$/.exec(stdout);
      if (!match?.[1]) return;
      const oomKills = parseMemorySampleNumber(match[2]);
      if (oomKills === undefined) return;
      return {
        incarnation,
        cgroup: match[1],
        oomKills,
        allocatedMemoryBytes: parseMemorySampleNumber(match[3]),
        lifetimePeakBytes: parseMemorySampleNumber(match[4]),
      };
    };
    return new Promise((resolve) => {
      deadline.addEventListener('abort', () => resolve(undefined), { once: true });
      void sample().then(resolve, () => resolve(undefined));
    });
  }

  async terminateRecordedExec(identity: NativeGoalProcessIdentity): Promise<number> {
    if (
      identity.backend !== 'docker' ||
      !/^[a-f0-9]{64}$/.test(identity.execId) ||
      !/^[a-f0-9]{12,64}$/.test(identity.containerId) ||
      !/^\/tmp\/\.autopod-stream-exec-[a-f0-9-]{36}\.pid$/.test(identity.pidPath)
    )
      throw new Error('Invalid recorded Docker exec identity');
    const exec = this.docker.getExec(identity.execId);
    const inspect = async () => {
      const result = await boundedDockerCall(exec.inspect(), {
        label: 'exec.inspect (recovery)',
        timeoutMs: DOCKER_CALL_TIMEOUTS.execInspect,
        logger: this.logger,
        containerId: identity.containerId,
      });
      if (result.ContainerID !== identity.containerId || result.ID !== identity.execId)
        throw new Error('Recorded Docker exec ownership changed');
      return result;
    };
    let current = await inspect();
    if (current.Running === true) {
      const result = await this.execInContainer(
        identity.containerId,
        ['sh', '-c', terminateStreamingProcessGroupScript(identity.pidPath)],
        { timeout: STREAMING_TERMINATION_TIMEOUT_MS },
      );
      if (result.exitCode !== 0) throw unverifiedExecExit();
      current = await inspect();
    }
    if (current.Running !== false || !isObservedExitCode(current.ExitCode))
      throw unverifiedExecExit();
    return current.ExitCode;
  }

  async refreshFirewall(containerId: string, script: string): Promise<void> {
    // Write script to container
    await this.writeFile(containerId, '/tmp/firewall.sh', script);

    // Execute as root (iptables requires root)
    const container = this.docker.getContainer(containerId);
    const exec = await boundedDockerCall(
      container.exec({
        Cmd: ['sh', '/tmp/firewall.sh'],
        AttachStdout: true,
        AttachStderr: true,
        User: 'root',
      }),
      {
        label: 'container.exec (refreshFirewall)',
        timeoutMs: DOCKER_CALL_TIMEOUTS.exec,
        logger: this.logger,
        containerId,
      },
    );

    const stream = await boundedDockerCall(exec.start({ hijack: true, stdin: false }), {
      label: 'exec.start (refreshFirewall)',
      timeoutMs: DOCKER_CALL_TIMEOUTS.execStart,
      logger: this.logger,
      containerId,
    });
    const { stdout, stderr } = await collectDemuxedOutput(stream, this.docker, 30_000);

    const inspection = await boundedDockerCall(exec.inspect(), {
      label: 'exec.inspect (refreshFirewall)',
      timeoutMs: DOCKER_CALL_TIMEOUTS.execInspect,
      logger: this.logger,
      containerId,
    });
    if (inspection.ExitCode !== 0) {
      this.logger.warn(
        { exitCode: inspection.ExitCode, stderr, stdout },
        'Firewall script exited with non-zero code',
      );
      throw new Error(`Firewall script failed with exit code ${inspection.ExitCode}`);
    }

    this.logger.info({ containerId, stdout: stdout.trim() }, 'Firewall rules applied');
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Demux a Docker attach stream into separate stdout/stderr strings.
 * Docker multiplexes stdout/stderr over a single stream with an 8-byte header per frame.
 */
function collectDemuxedOutput(
  stream: NodeJS.ReadableStream,
  docker: Dockerode,
  timeout?: number,
  maxOutputBytes?: number,
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    let stdoutBuf = '';
    let stderrBuf = '';
    let outputBytes = 0;
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const append = (chunk: Buffer, channel: 'stdout' | 'stderr') => {
      if (settled) return;
      outputBytes += chunk.length;
      if (maxOutputBytes !== undefined && outputBytes > maxOutputBytes) {
        // Closing a transport is not a remote termination receipt. Caller retains uncertainty.
        settle(
          new AutopodError(
            'Buffered execution output exceeded its evidence bound',
            'EXEC_OUTPUT_LIMIT',
            409,
          ),
        );
        (stream as NodeJS.ReadableStream & { destroy?: () => void }).destroy?.();
        return;
      }
      if (channel === 'stdout') stdoutBuf += chunk.toString('utf-8');
      else stderrBuf += chunk.toString('utf-8');
    };
    const stdoutWriter = new Writable({
      write(chunk: Buffer, _encoding, cb) {
        append(chunk, 'stdout');
        cb();
      },
    });
    const stderrWriter = new Writable({
      write(chunk: Buffer, _encoding, cb) {
        append(chunk, 'stderr');
        cb();
      },
    });

    const settle = (err?: Error) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (err) {
        reject(err);
      } else {
        resolve({ stdout: stdoutBuf, stderr: stderrBuf });
      }
    };

    // Use dockerode's modem demuxer to split stdout/stderr
    docker.modem.demuxStream(stream, stdoutWriter, stderrWriter);

    (stream as NodeJS.ReadableStream & { on: (...args: unknown[]) => unknown }).on('end', () =>
      settle(),
    );
    (stream as NodeJS.ReadableStream & { on: (...args: unknown[]) => unknown }).on(
      'error',
      (err: Error) => settle(err),
    );

    if (timeout && timeout > 0) {
      timer = setTimeout(() => {
        // Closing the attach stream does not prove the Docker exec process stopped.
        const partialOutput = boundOutput([stdoutBuf, stderrBuf].filter(Boolean).join('\n'));
        settle(
          Object.assign(
            new ExecInterruptedError({
              cause: 'timeout',
              timeoutMs: timeout,
              cleanup: 'unverified',
            }),
            { partialOutput },
          ),
        );
        (stream as NodeJS.ReadableStream & { destroy?: () => void }).destroy?.();
      }, timeout);
    }
  });
}

interface DemuxWriterContext {
  containerId: string;
  command: string[];
  logger: Logger;
}

/** Ceiling for the in-container tree termination (two 2 s signal rounds plus /proc scans). */
export const STREAMING_TERMINATION_TIMEOUT_MS = 15_000;

const DOCKER_WORKER_MEMORY_TIMEOUT_MS = 750;

interface WorkerMemorySample {
  incarnation: string;
  cgroup: string;
  oomKills: number;
  allocatedMemoryBytes?: number;
  lifetimePeakBytes?: number;
}

// Support cgroup v2 with the container cgroup mounted at the namespace root.
// Verify both PID 1 and this exec are direct members before reading local counts.
const DOCKER_WORKER_MEMORY_PROBE = [
  'exec 2>/dev/null',
  'PATH=/usr/bin:/bin',
  'cg=/sys/fs/cgroup',
  '[ "$(stat -f -c %t "$cg")" = 63677270 ] || exit 1',
  'grep -Fxq "0::/" "/proc/$$/cgroup" || exit 1',
  'members=$(head -c 65536 "$cg/cgroup.procs") || exit 1',
  'printf "%s\\n" "$members" | grep -Fxq 1 || exit 1',
  'printf "%s\\n" "$members" | grep -Fxq "$$" || exit 1',
  'identity=$(stat -Lc "%d:%i" "$cg") || exit 1',
  'kills=$(awk \'$1 == "oom_kill" { print $2 }\' "$cg/memory.events.local") || exit 1',
  'IFS= read -r limit < "$cg/memory.max" || limit=-',
  'IFS= read -r peak < "$cg/memory.peak" || peak=-',
  'printf "%s %s %s %s\\n" "$identity" "$kills" "$limit" "$peak"',
].join('\n');

function parseMemorySampleNumber(value: string | undefined): number | undefined {
  if (!value || !/^\d+$/.test(value)) return;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

/** Bounded re-inspection while Docker has not yet recorded a closed exec's exit. */
const EXEC_EXIT_INSPECT_RETRIES = 10;
const EXEC_EXIT_INSPECT_INTERVAL_MS = 250;

/** Raw exec end status retained when a buffered exec's exit was not observed. */
interface BufferedExecEndEvidence {
  execId: string;
  /** The attach stream ended; that alone does not prove the process exited. */
  streamEnded: true;
  inspections: number;
  inspectError?: 'timeout';
  /** Last inspect fields as Docker reported them; null when no inspect returned. */
  lastInspection: { Running: boolean | null; ExitCode: unknown; Pid: number | null } | null;
}

type BufferedExecEnd =
  | { observed: true; exitCode: number }
  | { observed: false; evidence: BufferedExecEndEvidence };

/**
 * Verified termination of a streaming exec and everything it started.
 *
 * The exec leader (`pid`) owns a dedicated session and process group, but agent
 * CLIs start tool processes that leave both: Claude's Bash tool detaches
 * background commands (`run_in_background`) into their own session, and such a
 * child keeps the CLI alive after its final result. Members are therefore the
 * leader's group, its session and every descendant (by parent PID), collected
 * before signalling so orphans reparented to PID 1 stay tracked. Each member is
 * recorded with its kernel start time, so a recycled PID is never signalled or
 * mistaken for a survivor. Exit 0 only when no non-zombie member remains.
 */
export function terminateStreamingProcessGroupScript(pidPath: string, strict = false): string {
  return [
    `pid_file=${pidPath}`,
    '[ -s "$pid_file" ] || exit 1',
    ...(strict
      ? [
          'read -r pid birth < "$pid_file" || exit 1',
          'case "$pid:$birth" in *[!0-9:]*|:*) exit 1;; esac',
          '[ "$pid" -gt 1 ] && [ -n "$birth" ] || exit 1',
          `owned_leader() { { IFS= read -r leader < "/proc/$pid/stat"; } 2>/dev/null || return 1; rest=\${leader##*) }; set -- $rest; [ "$1" != Z ] && [ "$3" = "$pid" ] && [ "$4" = "$pid" ] && [ "\${20}" = "$birth" ]; }`,
          'owned_leader || exit 1',
        ]
      : ['pid=$(cat "$pid_file")', 'case "$pid" in *[!0-9]*|"") exit 1;; esac']),
    '[ -d /proc/1 ] || exit 1',
    'self=$$',
    'tree=" "',
    // Fixed point over /proc: leader, group/session members and descendants.
    'collect() { changed=1; while [ "$changed" = 1 ]; do changed=0; for stat_file in /proc/[0-9]*/stat; do stat=; { IFS= read -r stat < "$stat_file"; } 2>/dev/null || continue; p=${stat%% *}; [ "$p" = "$self" ] && continue; case "$tree" in *" $p:"*) continue;; esac; rest=${stat##*) }; set -- $rest; member=0; if [ "$p" = "$pid" ] || [ "$3" = "$pid" ] || [ "$4" = "$pid" ]; then member=1; else case "$tree" in *" $2:"*) member=1;; esac; fi; [ "$member" = 1 ] || continue; tree="$tree$p:${20} "; changed=1; done; done; return 0; }',
    // A recorded member is live when the same process (PID and start time) is not a zombie.
    'member_live() { started=$2; stat=; { IFS= read -r stat < "/proc/$1/stat"; } 2>/dev/null || return 1; rest=${stat##*) }; set -- $rest; [ "$1" != "Z" ] && [ "${20}" = "$started" ]; }',
    'tree_alive() { for entry in $tree; do member_live "${entry%%:*}" "${entry#*:}" && return 0; done; return 1; }',
    `signal_tree() { ${strict ? '' : 'kill -"$1" -"$pid" 2>/dev/null || true; '}for entry in $tree; do member_live "\${entry%%:*}" "\${entry#*:}" && kill -"$1" "\${entry%%:*}" 2>/dev/null; done; return 0; }`,
    'collect',
    ...(strict ? ['owned_leader || exit 1'] : ['kill -TERM -"$pid" 2>/dev/null || true']),
    'signal_tree TERM',
    'i=0',
    'while collect && tree_alive && [ "$i" -lt 20 ]; do sleep 0.1; i=$((i + 1)); done',
    'collect',
    ...(strict ? [] : ['kill -KILL -"$pid" 2>/dev/null || true']),
    'signal_tree KILL',
    'i=0',
    'while collect && tree_alive && [ "$i" -lt 20 ]; do sleep 0.1; i=$((i + 1)); done',
    'collect',
    'tree_alive && exit 1',
    'rm -f "$pid_file"',
  ].join('; ');
}

function createGuardedDemuxWriter(
  target: PassThrough,
  streamName: 'stdout' | 'stderr',
  context: DemuxWriterContext,
): Writable {
  let loggedDrop = false;

  const logDrop = (err?: Error | null) => {
    if (loggedDrop) return;
    loggedDrop = true;
    context.logger.debug(
      {
        containerId: context.containerId,
        command: context.command,
        err,
        stream: streamName,
      },
      'Dropped Docker demux output after output stream closed',
    );
  };

  target.on('error', (err: Error) => {
    if (isExpectedClosedOutputWrite(err)) {
      logDrop(err);
      return;
    }
    context.logger.warn(
      {
        containerId: context.containerId,
        command: context.command,
        err,
        stream: streamName,
      },
      'Docker demux output stream error',
    );
  });

  const writer = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      if (target.destroyed || target.writableEnded || target.writableFinished) {
        logDrop();
        callback();
        return;
      }

      target.write(chunk, (err?: Error | null) => {
        if (err) logDrop(err);
        callback();
      });
    },
  });

  writer.on('error', (err: Error) => {
    context.logger.warn(
      {
        containerId: context.containerId,
        command: context.command,
        err,
        stream: streamName,
      },
      'Docker demux writer error',
    );
  });

  return writer;
}

function isExpectedClosedOutputWrite(err: Error): boolean {
  return (
    'code' in err &&
    (err.code === 'ERR_STREAM_WRITE_AFTER_END' || err.code === 'ERR_STREAM_PUSH_AFTER_EOF')
  );
}
