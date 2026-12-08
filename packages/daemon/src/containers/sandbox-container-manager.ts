import { createHash } from 'node:crypto';
import {
  chmodSync,
  cpSync,
  createWriteStream,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { type FileHandle, open, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, posix } from 'node:path';
import { Readable, Transform, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGzip } from 'node:zlib';
import {
  type ArtifactOutput,
  AutopodError,
  INPUTS_CONTAINER_DIR,
  type NativeGoalProcessIdentity,
} from '@autopod/shared';
import type Database from 'better-sqlite3';
import type { Logger } from 'pino';
import { type Pack as TarPack, pack as tarPack } from 'tar-stream';
import type {
  ContainerExecutionMetadata,
  ContainerManager,
  ContainerSpawnConfig,
  ContainerStartOptions,
  DirectoryExtractionOptions,
  ExecOptions,
  ExecResult,
  ExposedPort,
  ExposePortOptions,
  FileWriteOptions,
  RetainedSandboxCreate,
  SandboxFactsArtifactObserver,
  SandboxFactsArtifactProof,
  StreamingExecResult,
  TerminalSession,
  TerminalSessionOptions,
} from '../interfaces/container-manager.js';
import { recoveryFileError } from '../interfaces/recovery-files.js';
import {
  extractManagedSandboxOutput,
  SANDBOX_OUTPUT_INVENTORY,
} from '../managed/output-extraction.js';
import { assertDeliveryCleanupResourceAvailable } from '../pods/delivery-cleanup-holds.js';
import {
  assertNoAzureDisposalResource,
  assertNoOperatorDisposal,
} from '../pods/operator-disposal-repository.js';
import {
  assertFinalizationResourceAvailable,
  ownsRetainedFinalizationStop,
} from '../pods/retained-finalization-repository.js';
import { createSandboxComputeCost } from '../pods/sandbox-compute-cost.js';
import { assertSourceResourceReleasable } from '../pods/source-custody-guards.js';
import { assertValidationResourceSettled } from '../pods/validation-execution-evidence.js';
import { azureRuntimeInventoryCollector } from './azure-runtime-inventory.js';
import { AzureSandboxApiClient } from './azure-sandbox-api-client.js';
import {
  CGROUP_EXECUTION_METADATA_PROBE,
  parseCgroupExecutionMetadata,
} from './cgroup-execution-metadata.js';
import { assertDirectoryExtractionCurrent } from './directory-extraction-ownership.js';
import {
  ExecNotDispatchedError,
  isObservedExitCode,
  unverifiedExecExit,
} from './exec-exit-evidence.js';
import {
  parseRecoveryContent,
  parseRecoveryListing,
  recoveryReaderArgs,
} from './recovery-file-reader.js';
import type { SandboxPortAuth } from './sandbox-api-client.js';
import {
  egressPolicyForMode,
  type SandboxApiClient,
  type SandboxDescriptor,
  type SandboxExecOptions,
  type SandboxRegistryCredentials,
  type SandboxResourceTier,
} from './sandbox-api-client.js';
import {
  FACTS_ARTIFACT_OUTPUT_BYTES,
  FACTS_ARTIFACT_TIMEOUT_MS,
  sandboxFactsArtifactCommand,
  sandboxFactsArtifactProof,
} from './sandbox-facts-artifact.js';
import { runSandboxObservedExec } from './sandbox-observed-exec.js';
import {
  DEFAULT_SANDBOX_TIER,
  resolveSandboxTier,
  type SandboxDefaultTier,
  sandboxTierLabel,
} from './sandbox-tiers.js';
import type { SandboxWakeupJournal } from './sandbox-wakeup-journal.js';
import { exportSandboxWorkspace, isExcludedPath } from './sandbox-workspace-export.js';

export interface SandboxContainerManagerOptions {
  /** Explicit managed-mode ledger; native spawn remains unchanged. */
  managedDatabase?: Database.Database;
  /** Required for Azure resume mutations; independent of managed/native execution accounting. */
  wakeupJournal?: SandboxWakeupJournal;
  /**
   * Tier used when a spawn carries no `memoryBytes` hint (default: 'L'). This is
   * the fleet default, not the maximum: larger bundles are explicit opt-in.
   */
  defaultTier?: SandboxDefaultTier;
  /** Test seam for exercising multi-part archive uploads. */
  volumeUploadChunkBytes?: number;
  /** Volume archives built and uploaded at the same time (default 2). */
  volumeUploadConcurrency?: number;
  /** Largest compressed volume archive accepted for upload (default 4 GiB). */
  volumeArchiveMaxBytes?: number;
  /** Directory for temporary volume archives (default: the OS temporary directory). */
  volumeArchiveDirectory?: string;
}

const SANDBOX_VOLUME_UPLOAD_CONCURRENCY = 2;
const SANDBOX_VOLUME_ARCHIVE_MAX_BYTES = 4 * 1024 ** 3;

/**
 * Operator overrides for volume uploads. Unset or invalid values keep the defaults.
 * Archives are stored on disk while they upload, so the worst case is
 * concurrency × limit of temporary disk space.
 */
export function sandboxVolumeUploadOptions(
  env: Record<string, string | undefined>,
): Pick<SandboxContainerManagerOptions, 'volumeUploadConcurrency' | 'volumeArchiveMaxBytes'> {
  const positive = (value: string | undefined) => {
    const parsed = Number(value);
    return value?.trim() && Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
  };
  const concurrency = positive(env.SANDBOX_VOLUME_UPLOAD_CONCURRENCY);
  const maxBytes = positive(env.SANDBOX_VOLUME_MAX_ARCHIVE_BYTES);
  return {
    ...(concurrency ? { volumeUploadConcurrency: concurrency } : {}),
    ...(maxBytes ? { volumeArchiveMaxBytes: maxBytes } : {}),
  };
}

/** Runs at most `limit` tasks at once; later callers wait in arrival order. */
class ConcurrencyLimit {
  private active = 0;
  private readonly waiting: Array<() => void> = [];

  constructor(private readonly limit: number) {}

  async run<T>(task: () => Promise<T>): Promise<T> {
    // A released slot is handed directly to the next waiter, so `active` stays unchanged.
    if (this.active >= this.limit) await new Promise<void>((resolve) => this.waiting.push(resolve));
    else this.active++;
    try {
      return await task();
    } finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.active--;
    }
  }
}

const SANDBOX_VOLUME_EXTRACT_TIMEOUT_MS = 5 * 60 * 1000;
// One native bounded result only. Expiry holds the resource; no supervisor cleanup or replay.
const RETAINED_SANDBOX_MUTATION_TIMEOUT_MS = 30_000;

async function retainedMutation<T>(
  assertCurrent: () => void,
  dispatch: () => Promise<T>,
): Promise<T> {
  assertCurrent();
  try {
    return await dispatch();
  } finally {
    assertCurrent();
  }
}

const SANDBOX_VOLUME_UPLOAD_CHUNK_BYTES = 64 * 1024 * 1024;
const SANDBOX_VOLUME_ARCHIVE_ATTEMPTS = 3;
const SANDBOX_ARCHIVE_UID = 1000;
const SANDBOX_ARCHIVE_GID = 1000;

export interface SandboxContainerManagerConfig {
  /** Azure subscription ID. */
  subscriptionId: string;
  /** Resource group hosting the SandboxGroup (Microsoft.App/SandboxGroups). */
  resourceGroup: string;
  /** Azure region for sandbox placement (e.g. "swedencentral"). */
  location: string;
  /** Sandbox group name. Defaults to `autopod-spike` for the prototype. */
  sandboxGroup?: string;
  /** Skip ARM group read/create; use when the group is managed out-of-band. */
  assumeGroupExists?: boolean;
  readyDiskImageId?: string;
  /** User-assigned managed identity used by the sandbox group to pull private ACR images. */
  imagePullIdentityResourceId?: string;
  /** Transient registry credentials used for disk-image creation. Prefer managed identity. */
  registryCredentials?: SandboxRegistryCredentials;
  /** Resolve mutable image tags to their current manifest digest for persistent disk-image keys. */
  resolveImageDigest?: (image: string) => Promise<string | undefined>;
  /** Fleet default tier when a spawn carries no memory hint (default: 'L'; never an opt-in XL–3XL bundle). */
  tier?: SandboxDefaultTier;
}

/**
 * Azure Container Apps **Sandboxes** container manager — the replacement for the
 * removed ACI backend (`executionTarget: 'sandbox'`).
 *
 * All the mapping logic between the `ContainerManager` contract and the
 * Sandboxes data-plane lives here and is fully unit-testable against a fake
 * {@link SandboxApiClient}:
 *   - `ContainerSpawnConfig` → create args (image, tier from `memoryBytes`,
 *     initial egress policy from `networkPolicyMode` + `allowedHosts`)
 *   - `stop()`/`start()` → snapshot suspend/resume
 *   - host bind mounts → best-effort upload at spawn (Sandboxes have no bind mounts)
 *   - `extractDirectoryFromContainer` → chunked archive for full workspace exports,
 *     list/read for filtered paths, into the same
 *     staging-and-mirror sync-back strategy as Docker
 *   - `execStreaming` → native streaming when the client exposes it; otherwise
 *     rejected because buffered exec breaks long-running agent runtime semantics
 *
 * The Azure adapter uses the preview data-plane shape confirmed by
 * `spikes/aca-sandbox/probe.py`: buffered exec, file read/write, host-rule egress,
 * directory list/read extraction, and stop/resume lifecycle — plus WebSocket
 * streaming exec (`/exec/stream`), confirmed from the JS reference SDK and
 * documented in `docs/azure-container-apps-sandboxes.md`.
 */
export class SandboxContainerManager implements ContainerManager {
  private readonly client: SandboxApiClient;
  private readonly logger: Logger;
  private readonly defaultTier: SandboxResourceTier;
  private readonly volumeUploadChunkBytes: number;
  private readonly volumeUploads: ConcurrencyLimit;
  private readonly volumeArchiveMaxBytes: number;
  private readonly volumeArchiveDirectory: string;
  private readonly egressPolicies = new Map<string, ReturnType<typeof egressPolicyForMode>>();
  private readonly managedDatabase?: Database.Database;
  private stopComputeSampler?: () => void;

  stopComputeObservations(): void {
    this.stopComputeSampler?.();
  }

  constructor(
    client: SandboxApiClient,
    logger: Logger,
    options: SandboxContainerManagerOptions = {},
  ) {
    this.client = client;
    this.managedDatabase = options.managedDatabase;
    this.logger = logger;
    this.defaultTier = options.defaultTier ?? DEFAULT_SANDBOX_TIER;
    this.volumeUploadChunkBytes = Math.max(
      1,
      options.volumeUploadChunkBytes ?? SANDBOX_VOLUME_UPLOAD_CHUNK_BYTES,
    );
    this.volumeUploads = new ConcurrencyLimit(
      Math.max(1, options.volumeUploadConcurrency ?? SANDBOX_VOLUME_UPLOAD_CONCURRENCY),
    );
    this.volumeArchiveMaxBytes = Math.max(
      1,
      options.volumeArchiveMaxBytes ?? SANDBOX_VOLUME_ARCHIVE_MAX_BYTES,
    );
    this.volumeArchiveDirectory = options.volumeArchiveDirectory ?? tmpdir();
  }

  get executionResourceScope(): string | undefined {
    return this.client.executionResourceScope;
  }

  runtimeInventoryCollector() {
    return azureRuntimeInventoryCollector(this.client);
  }

  get readyDiskImageId(): string | undefined {
    return this.client.readyDiskImageId;
  }

  get supportsStreamingExec(): boolean {
    return typeof this.client.execStream === 'function';
  }

  /**
   * Build a manager backed by the Azure adapter — the wiring entry point
   * used by the daemon. Equivalent to
   * `new SandboxContainerManager(new AzureSandboxApiClient(config, logger), logger, ...)`.
   */
  static withAzureClient(
    config: SandboxContainerManagerConfig,
    logger: Logger,
    options: Omit<SandboxContainerManagerOptions, 'defaultTier'> = {},
  ): SandboxContainerManager {
    const db = options.managedDatabase;
    let stopped = false;
    let computeTimer: ReturnType<typeof setInterval> | undefined;
    const costs = (() => {
      try {
        return db ? createSandboxComputeCost(db) : undefined;
      } catch (error) {
        logger.warn({ error }, 'Compute ledger unavailable');
        return undefined;
      }
    })();
    const client = new AzureSandboxApiClient(
      {
        observeCompute: (id, response) => {
          if (stopped || !costs || !db) return;
          const key = JSON.stringify([client.executionResourceScope, id]);
          const previous = costs.last(key);
          if (response && response.id !== id) {
            if (previous) costs.observe({ ...previous, at: Date.now(), state: 'unknown' });
            return;
          }
          const labels = response?.labels ?? response?.properties?.labels;
          const labelledOwner =
            labels?.managedBy === 'autopod' && labels.podId
              ? (db
                  .prepare('SELECT id FROM retained_pods WHERE id=? AND execution_target=?')
                  .get(labels.podId, 'sandbox') as { id: string } | undefined)
              : undefined;
          const podId = previous?.podId ?? labelledOwner?.id;
          if (!podId) return;
          if (labels?.podId && labels.podId !== podId) {
            if (previous) costs.observe({ ...previous, at: Date.now(), state: 'unknown' });
            return;
          }
          const memory = /^(\d+(?:\.\d+)?)(Mi|Gi)$/.exec(String(response?.resources?.memory));
          const cpu = /^(\d+(?:\.\d+)?)(m?)$/.exec(String(response?.resources?.cpu));
          costs.observe({
            resourceKey: key,
            sandboxId: id,
            podId,
            region: config.location,
            at: Date.now(),
            state:
              response === null
                ? 'terminal'
                : response.state === 'Running'
                  ? 'running'
                  : ['Stopped', 'Suspended', 'Idle'].includes(response.state ?? '')
                    ? 'stopped'
                    : 'unknown',
            cpu: cpu ? Number(cpu[1]) / (cpu[2] === 'm' ? 1000 : 1) : null,
            gib: memory ? Number(memory[1]) / (memory[2] === 'Gi' ? 1 : 1024) : null,
          });
        },
        subscriptionId: config.subscriptionId,
        resourceGroup: config.resourceGroup,
        location: config.location,
        sandboxGroup: config.sandboxGroup,
        assumeGroupExists: config.assumeGroupExists,
        readyDiskImageId: config.readyDiskImageId,
        imagePullIdentityResourceId: config.imagePullIdentityResourceId,
        registryCredentials: config.registryCredentials,
        resolveImageDigest: config.resolveImageDigest,
        wakeupJournal: options.wakeupJournal,
        assertCreateAllowed: (podId) => {
          if (db) assertNoOperatorDisposal(db, podId);
        },
        assertExecutionAllowed: (sandboxId) => {
          if (db) assertNoAzureDisposalResource(db, sandboxId);
        },
        assertWakeAllowed: (id) => {
          if (!db) return;
          assertNoAzureDisposalResource(db, id);
          assertValidationResourceSettled(db, id);
          const owners = db
            .prepare(`SELECT id FROM pods WHERE execution_target='sandbox' AND container_id=?
              UNION SELECT pod_id AS id FROM sandbox_compute_cost WHERE resource_key=?`)
            .all(id, JSON.stringify([client.executionResourceScope, id])) as { id: string }[];
          for (const owner of owners) assertNoOperatorDisposal(db, owner.id);
        },
        assertStopAllowed: (id) => {
          if (options.managedDatabase)
            assertDeliveryCleanupResourceAvailable(options.managedDatabase, id, 'sandbox');
          if (
            options.managedDatabase &&
            !ownsRetainedFinalizationStop(options.managedDatabase, id, 'sandbox')
          )
            assertSourceResourceReleasable(options.managedDatabase, id);
        },
        assertReleaseAllowed: (id) => {
          if (options.managedDatabase)
            assertDeliveryCleanupResourceAvailable(options.managedDatabase, id, 'sandbox');
          if (options.managedDatabase) assertSourceResourceReleasable(options.managedDatabase, id);
        },
      },
      logger,
    );
    if (costs && db) {
      try {
        for (const o of costs.tracked()) {
          if (o.resourceKey === JSON.stringify([client.executionResourceScope, o.sandboxId]))
            costs.observe({ ...o, at: Math.max(Date.now(), o.at + 1), state: 'unknown' });
        }
      } catch (error) {
        logger.warn({ error }, 'Compute restart boundary unavailable');
      }
      let sampling = false;
      // One in-flight observer; transport supplies bounded retries/backoff. Never wakes resources.
      computeTimer = setInterval(() => {
        if (stopped || sampling) return;
        sampling = true;
        void (async () => {
          const current = db
            .prepare(
              "SELECT container_id FROM pods WHERE execution_target='sandbox' AND container_id IS NOT NULL",
            )
            .all() as { container_id: string }[];
          const tracked = costs
            .tracked()
            .filter(
              (o) => o.resourceKey === JSON.stringify([client.executionResourceScope, o.sandboxId]),
            );
          const ids = new Set([
            ...current.map((r) => r.container_id),
            ...tracked.map((o) => o.sandboxId),
          ]);
          for (const id of ids) {
            if (stopped) break;
            if (
              costs.last(JSON.stringify([client.executionResourceScope, id]))?.state === 'terminal'
            )
              continue;
            try {
              await client.sampleCompute(id);
            } catch {
              const previous = tracked.find((o) => o.sandboxId === id);
              if (previous) costs.observe({ ...previous, at: Date.now(), state: 'unknown' });
            }
          }
        })()
          .catch((error) => logger.warn({ error }, 'Compute sampler unavailable'))
          .finally(() => {
            sampling = false;
          });
      }, 30_000);
      computeTimer.unref();
    }
    const manager = new SandboxContainerManager(client, logger, {
      ...options,
      defaultTier: config.tier ?? DEFAULT_SANDBOX_TIER,
    });
    manager.stopComputeSampler = () => {
      stopped = true;
      if (computeTimer) clearInterval(computeTimer);
    };
    return manager;
  }

  async getResourceKey(containerId: string): Promise<string> {
    if (!this.client.getResourceKey)
      throw new AutopodError(
        'Sandbox provider namespace unavailable',
        'CONTAINER_RESOURCE_IDENTITY_UNAVAILABLE',
        409,
      );
    return this.client.getResourceKey(containerId);
  }

  async getExecutionMetadata(containerId: string): Promise<ContainerExecutionMetadata> {
    const [kernel, allocation, image] = await Promise.allSettled([
      this.execInContainer(containerId, ['node', '-e', CGROUP_EXECUTION_METADATA_PROBE], {
        timeout: 10000,
      }),
      this.client.getResourceAllocation?.(containerId) ?? Promise.resolve(null),
      this.client.getImageDigest?.(containerId) ?? Promise.resolve(null),
    ]);
    const metadata = parseCgroupExecutionMetadata(
      kernel.status === 'fulfilled' ? kernel.value : { exitCode: 1, stdout: '', stderr: '' },
    );
    if (image.status === 'fulfilled' && image.value && /^sha256:[a-f0-9]{64}$/.test(image.value)) {
      metadata.imageDigest = image.value;
    }
    // Sandboxes may enforce allocation at the VM boundary without cgroup mounts.
    // Merge fresh provider evidence, retaining any stricter observed guest limit.
    if (allocation.status === 'fulfilled' && allocation.value) {
      for (const key of ['memoryLimitBytes', 'cpuLimit'] as const) {
        const value = allocation.value[key];
        if (
          typeof value !== 'number' ||
          !Number.isFinite(value) ||
          value <= 0 ||
          (key === 'memoryLimitBytes' && !Number.isSafeInteger(value))
        )
          continue;
        metadata[key] = metadata[key] === null ? value : Math.min(metadata[key], value);
      }
    }
    return metadata;
  }

  async spawnRetainedSandbox(
    config: ContainerSpawnConfig,
    custody: RetainedSandboxCreate,
  ): Promise<string> {
    const [volume, ...extras] = config.volumes ?? [];
    if (
      !this.client.createRetainedSandbox ||
      this.client.supportsBoundedExec !== true ||
      !volume ||
      extras.length ||
      !volume.readOnly ||
      volume.container !== '/mnt/saved-checkout.git' ||
      !lstatSync(volume.host).isDirectory()
    )
      throw new AutopodError(
        'Retained Sandbox creation unavailable',
        'SAVED_HOST_CHECKS_ONLY',
        409,
      );
    assertRegistryQualifiedImage(config.image);
    const tier = resolveSandboxTier(config.memoryBytes, this.defaultTier);
    const egressPolicy = egressPolicyForMode(config.networkPolicyMode, config.allowedHosts ?? []);
    custody.assertCurrent();
    const id = await this.client.createRetainedSandbox(
      {
        image: config.image,
        tier,
        egressPolicy,
        env: config.env,
        podId: config.podId,
      },
      custody,
    );
    const assertCandidate = () => custody.assertCandidate(id);
    assertCandidate();
    this.egressPolicies.set(id, egressPolicy);
    // Never use ordinary spawn's delete-on-upload-failure block: a created
    // resource or an uncertain create/upload stays under the saved-host hold.
    config.onProgress?.('Uploading exact saved source to retained Sandbox…');
    await this.uploadPath(id, volume.host, volume.container, 0, false, assertCandidate);
    assertCandidate();
    return id;
  }

  get supportsSandboxCreateBoundary(): boolean {
    return this.client.supportsSandboxCreateBoundary === true;
  }

  async spawn(config: ContainerSpawnConfig): Promise<string> {
    assertRegistryQualifiedImage(config.image);

    // Refuses an unsupported request before allocating a sandbox: never clamps
    // down, and never rounds up into an opt-in (more expensive) bundle.
    const tier = resolveSandboxTier(config.memoryBytes, this.defaultTier);
    const egressPolicy = egressPolicyForMode(config.networkPolicyMode, config.allowedHosts ?? []);

    if (config.beforeSandboxCreate && !this.supportsSandboxCreateBoundary)
      throw new Error('Sandbox create observation unavailable');
    const sandboxId = await this.client.createSandbox({
      ...(config.beforeSandboxCreate && {
        allocationObserver: {
          beforeSend: config.beforeSandboxCreate,
          accepted: (id: string) => {
            config.onCreated?.(id);
            this.egressPolicies.set(id, egressPolicy);
          },
        },
      }),
      image: config.image,
      tier,
      egressPolicy,
      env: config.env,
      podId: config.podId,
    });
    if (!config.beforeSandboxCreate) this.egressPolicies.set(sandboxId, egressPolicy);

    try {
      if (!config.beforeSandboxCreate) config.onCreated?.(sandboxId);
      if (config.volumes?.length) {
        config.onProgress?.('Uploading workspace to sandbox…');
        await this.uploadVolumes(sandboxId, config.volumes);
        if (
          config.volumes.some(
            (volume) => volume.container === INPUTS_CONTAINER_DIR && volume.readOnly,
          )
        ) {
          const protectedInputs = await this.client.exec(
            sandboxId,
            [
              'python3',
              '-c',
              `import os
root='/autopod/inputs'
if os.path.realpath(root) != root or not os.path.isdir(root): raise RuntimeError('unsafe input root')
for directory, dirs, files in os.walk(root):
 if os.path.islink(directory) or any(os.path.islink(os.path.join(directory,name)) for name in dirs): raise RuntimeError('unsafe input directory')
 os.chown(directory,0,0);os.chmod(directory,0o555)
 for name in files:
  file=os.path.join(directory,name)
  if os.path.islink(file): raise RuntimeError('unsafe input file')
  os.chown(file,0,0);os.chmod(file,0o444)
os.chown('/autopod',0,0);os.chmod('/autopod',0o755)
`,
            ],
            { user: 'root' },
          );
          if (protectedInputs.exitCode !== 0)
            throw new Error('Cannot protect sandbox reference inputs');
        }
      }
    } catch (err) {
      await this.kill(sandboxId).catch((deleteErr) => {
        this.logger.warn({ err: deleteErr, sandboxId }, 'Failed to clean up sandbox after upload');
      });
      throw err;
    }

    this.logger.info(
      {
        podId: config.podId,
        sandboxId,
        tier,
        bundle: sandboxTierLabel(tier),
        networkPolicyMode: config.networkPolicyMode ?? 'allow-all',
        egressDefault: egressPolicy.defaultAction,
        egressRules: egressPolicy.hostRules.length,
      },
      'Sandbox spawned',
    );
    return sandboxId;
  }

  async ensureManagedContainer(config: ContainerSpawnConfig): Promise<string> {
    const db = this.managedDatabase;
    const digest = config.managedSpecDigest;
    if (!db || !digest || !this.client.findManagedSandbox || !config.image.includes('@sha256:'))
      throw new Error('managed-sandbox-enforcement-unavailable');
    // Same resolver as ordinary spawn, applied before any claim, discovery or create.
    const tier = resolveSandboxTier(config.memoryBytes, this.defaultTier);
    assertRegistryQualifiedImage(config.image);
    const prior = db
      .prepare('SELECT * FROM managed_sandbox_allocations WHERE pod_id=?')
      .get(config.podId) as
      | { spec_digest: string; sandbox_id: string | null; phase: string }
      | undefined;
    if (prior && prior.spec_digest !== digest) throw new Error('managed-sandbox-identity-conflict');
    let id = await this.client.findManagedSandbox(config.podId, digest);
    if (prior?.sandbox_id && id !== prior.sandbox_id)
      throw new Error('managed-sandbox-identity-missing');
    const policy = {
      ...egressPolicyForMode(config.networkPolicyMode, config.allowedHosts ?? []),
      trafficInspection: 'Full' as const,
    };
    if (!id) {
      const claimed = db
        .prepare(
          "INSERT OR IGNORE INTO managed_sandbox_allocations(pod_id,spec_digest,phase) VALUES (?,?,'creating')",
        )
        .run(config.podId, digest).changes;
      if (!claimed) throw new Error('managed-sandbox-create-uncertain');
      id = await this.client.createSandbox({
        podId: config.podId,
        managedSpecDigest: digest,
        image: config.image,
        tier,
        egressPolicy: policy,
        env: config.env,
      });
    }
    db.prepare(
      "UPDATE managed_sandbox_allocations SET sandbox_id=?,phase=CASE WHEN phase='ready' THEN phase ELSE 'created' END WHERE pod_id=? AND spec_digest=?",
    ).run(id, config.podId, digest);
    config.onCreated?.(id);
    if (prior?.phase === 'ready') return id;
    if ((await this.client.getStatus(id)) !== 'running')
      throw new Error('managed-sandbox-not-running');
    await this.client.updateEgress(id, policy);
    for (const volume of config.volumes ?? [])
      if (!existsSync(volume.host)) throw new Error('managed-sandbox-volume-missing');
    await this.uploadVolumes(id, config.volumes ?? []);
    const readonly = (config.volumes ?? [])
      .filter((volume) => volume.readOnly)
      .map((volume) => volume.container);
    const hardened = await this.client.exec(
      id,
      [
        'python3',
        '-c',
        `import os,stat,sys
for root in sys.argv[1:]:
 if not root.startswith(('/inputs/','/repositories/')): raise RuntimeError('invalid readonly root')
 parent=os.path.dirname(root)
 if os.path.islink(parent) or os.path.islink(root): raise RuntimeError('unsafe readonly root')
 os.chown(parent,0,0);os.chmod(parent,0o755)
 for directory,dirs,files in os.walk(root,followlinks=False):
  os.chown(directory,0,0);os.chmod(directory,0o555)
  for name in files+dirs:
   file=os.path.join(directory,name);os.chown(file,0,0,follow_symlinks=False)
   if not os.path.islink(file): os.chmod(file,0o555 if os.path.isdir(file) else (0o555 if os.stat(file).st_mode & 0o111 else 0o444))
`,
        ...readonly,
      ],
      { user: 'root' },
    );
    if (hardened.exitCode !== 0) throw new Error('managed-sandbox-readonly-unavailable');
    db.prepare("UPDATE managed_sandbox_allocations SET phase='ready' WHERE pod_id=?").run(
      config.podId,
    );
    return id;
  }

  async isPodExecutionStopped(podId: string, containerId: string | null): Promise<boolean> {
    const managed = this.managedDatabase
      ?.prepare('SELECT sandbox_id FROM managed_sandbox_allocations WHERE pod_id=?')
      .get(podId) as { sandbox_id: string | null } | undefined;
    if (managed && !managed.sandbox_id) return false;
    const listed = await this.client.listSandboxes?.({ requireComplete: true });
    if (!listed) return false;
    const matches = (resource: SandboxDescriptor) =>
      resource.labels.podId === podId ||
      resource.id === containerId ||
      resource.id === managed?.sandbox_id;
    // Without any exact identity we cannot rule out a create whose reply was lost.
    if (!containerId && !managed?.sandbox_id && !listed.some(matches)) return false;
    return listed.every((resource) => {
      if (matches(resource)) return ['Stopped', 'Suspended', 'Idle'].includes(resource.state ?? '');
      return resource.labels.managedBy !== 'autopod' || Boolean(resource.labels.podId);
    });
  }

  async observeSandboxDisposalAbsence(sandboxId: string): Promise<boolean> {
    return (await this.client.observeDisposalAbsence?.(sandboxId)) ?? false;
  }

  async observeExactSandbox(sandboxId: string, signal: AbortSignal) {
    return (
      (await this.client.observeInventorySandbox?.(sandboxId, signal)) ??
      ({ kind: 'unverified' } as const)
    );
  }

  async listSandboxDisposalInventory(): Promise<SandboxDescriptor[]> {
    if (!this.client.listSandboxes) throw new Error('Sandbox inventory unavailable');
    return this.client.listSandboxes({ requireComplete: true });
  }

  async dispatchSandboxDisposalDelete(
    sandboxId: string,
    validate: () => Promise<void>,
    admit: () => void,
  ): Promise<void> {
    if (!this.client.dispatchDisposalDelete) throw new Error('Exact Azure DELETE unavailable');
    await this.client.dispatchDisposalDelete(sandboxId, validate, admit);
  }

  observeHostedRestart(podId: string, ids: string[], signal: AbortSignal) {
    return this.observeExactSandboxSet(
      podId,
      ids,
      signal,
      this.client.observeRestartSandbox?.bind(this.client),
      false,
    );
  }

  observeSandboxDisposalSet(podId: string, ids: string[], signal: AbortSignal) {
    return this.observeExactSandboxSet(
      podId,
      ids,
      signal,
      this.client.observeDisposalSandbox?.bind(this.client),
      true,
    );
  }

  private async observeExactSandboxSet<State extends string>(
    podId: string,
    ids: string[],
    signal: AbortSignal,
    observe: ((id: string, podId: string, signal: AbortSignal) => Promise<State>) | undefined,
    inventoryLast: boolean,
  ) {
    const client = this.client;
    if (!client.listSandboxes || !observe || !client.hasRestartMutation) return null;
    if (client.hasRestartMutation(podId, ids)) return null;
    const inventoryOptions = { requireComplete: true, signal };
    const before = inventoryLast ? undefined : await client.listSandboxes(inventoryOptions);
    const exact: Array<{ id: string; state: State }> = [];
    for (let offset = 0; offset < ids.length; offset += 4) {
      exact.push(
        ...(await Promise.all(
          ids.slice(offset, offset + 4).map(async (id) => {
            return { id, state: await observe(id, podId, signal) };
          }),
        )),
      );
    }
    const inventory = before ?? (await client.listSandboxes(inventoryOptions));
    if (inventory.length > 4096) return null;
    signal.throwIfAborted();
    if (client.hasRestartMutation(podId, ids)) return null;
    return {
      inventory: inventory.map(({ id, labels, state }) => ({
        id,
        owner: labels.podId ?? null,
        managedBy: labels.managedBy ?? null,
        state: state ?? null,
      })),
      exact,
    };
  }

  /** Enumerate the configured group for the orphan reaper. */
  async listSandboxes(): Promise<SandboxDescriptor[] | undefined> {
    if (!this.client.listSandboxes) return undefined;
    return this.client.listSandboxes();
  }

  async kill(containerId: string): Promise<void> {
    if (this.managedDatabase) {
      assertDeliveryCleanupResourceAvailable(this.managedDatabase, containerId, 'sandbox');
      assertSourceResourceReleasable(this.managedDatabase, containerId);
    }
    try {
      await this.client.destroy(containerId);
    } catch (error) {
      if (!isSandboxNotFound(error)) throw error;
    }
    this.egressPolicies.delete(containerId);
  }

  async refreshFirewall(containerId: string, script: string): Promise<void> {
    if (this.managedDatabase)
      assertFinalizationResourceAvailable(this.managedDatabase, containerId);
    const policy = parseSandboxEgressRefresh(script) ?? this.egressPolicies.get(containerId);
    if (!policy) {
      throw new Error(
        `No sandbox egress policy available for ${containerId}; pass a sandbox egress refresh payload`,
      );
    }
    await this.client.updateEgress(containerId, policy);
    this.egressPolicies.set(containerId, policy);
    this.logger.debug(
      {
        sandboxId: containerId,
        defaultAction: policy.defaultAction,
        rules: policy.hostRules.length,
      },
      'Sandbox egress policy refreshed',
    );
  }

  async stop(containerId: string): Promise<void> {
    if (this.managedDatabase)
      assertDeliveryCleanupResourceAvailable(this.managedDatabase, containerId, 'sandbox');
    if (
      this.managedDatabase &&
      !ownsRetainedFinalizationStop(this.managedDatabase, containerId, 'sandbox')
    )
      assertSourceResourceReleasable(this.managedDatabase, containerId);
    await this.client.suspend(containerId, 'memory');
  }

  async start(containerId: string, options: ContainerStartOptions = {}): Promise<void> {
    if (this.managedDatabase)
      assertFinalizationResourceAvailable(this.managedDatabase, containerId);
    options.assertCurrent?.();
    await this.client.resume(containerId, options);
    options.assertCurrent?.();
  }

  async writeFile(
    containerId: string,
    path: string,
    content: string | Buffer,
    options?: FileWriteOptions,
  ): Promise<void> {
    if (this.managedDatabase)
      assertFinalizationResourceAvailable(this.managedDatabase, containerId);
    options?.assertCurrent?.();
    const buf = typeof content === 'string' ? Buffer.from(content, 'utf-8') : content;
    await this.client.writeFile(
      containerId,
      path,
      buf,
      options
        ? {
            timeoutMs: options.timeoutMs,
            singleAttempt: options.singleAttempt,
            beforeSend: options.assertCurrent,
          }
        : undefined,
    );
    options?.assertCurrent?.();
    if (options?.mode === undefined) return;
    // The files endpoint writes as root; hand the file to the container user before narrowing it.
    const mode = options.mode.toString(8).padStart(4, '0');
    for (const command of [
      ['chown', '1000:1000', path],
      ['chmod', mode, path],
    ]) {
      const result = await this.execInContainer(containerId, command, {
        user: 'root',
        timeout: 5_000,
      });
      if (result.exitCode !== 0)
        throw new AutopodError(
          `Cannot protect container file ${path}`,
          'SECRET_FILE_PERMISSIONS',
          503,
        );
    }
  }

  async writeManagedControl(
    containerId: string,
    stateRoot: string,
    key: string,
    content: string,
  ): Promise<void> {
    if (!/^\/run\/dispatcher-managed-[A-Za-z0-9-]+$/.test(stateRoot))
      throw new Error('managed-codex-follow-up-file-binding-invalid');
    if (!/^[A-Za-z0-9_-]{1,200}$/.test(key))
      throw new Error('managed-codex-follow-up-file-key-invalid');
    if (Buffer.byteLength(content) > 16 * 1024)
      throw new Error('managed-codex-follow-up-file-size-invalid');
    const payload = Buffer.from(content, 'utf8');
    const prefix = `${stateRoot}/followup-${key}`;
    // Azure's files endpoint writes as root. The root-owned 0700 state directory
    // therefore remains inaccessible to the untrusted workspace process. Publish
    // the digest marker last so the loopback server never observes a partial body.
    try {
      await this.client.writeFile(containerId, `${prefix}.json`, payload);
    } catch (error) {
      throw managedControlFileError('payload', error);
    }
    try {
      await this.client.writeFile(
        containerId,
        `${prefix}.ready`,
        Buffer.from(createHash('sha256').update(payload).digest('hex'), 'ascii'),
      );
    } catch (error) {
      throw managedControlFileError('ready', error);
    }
  }

  private async runRecoveryReader(
    containerId: string,
    command: string[],
    options: ContainerStartOptions,
  ) {
    options.assertCurrent?.();
    if (this.managedDatabase)
      assertFinalizationResourceAvailable(this.managedDatabase, containerId);
    if ((await this.client.getStatus(containerId)) !== 'running')
      recoveryFileError(
        'The original environment is not running. No automatic start was attempted.',
      );
    options.assertCurrent?.();
    const result = await this.client.exec(containerId, command, {
      timeoutMs: 15_000,
      singleAttempt: true,
      beforeSend: options.assertCurrent,
      env: { PATH: '/usr/local/bin:/usr/bin:/bin' },
    });
    options.assertCurrent?.();
    if (result.exitCode !== 0)
      recoveryFileError(
        'Original files could not be read. Python 3 and a regular /workspace directory are required. No saved-source fallback was used.',
      );
    return result.stdout;
  }

  async listRecoveryFiles(containerId: string, options: ContainerStartOptions) {
    return parseRecoveryListing(
      await this.runRecoveryReader(containerId, recoveryReaderArgs('list', '/workspace'), options),
    );
  }

  async readRecoveryFile(
    containerId: string,
    path: string,
    version: string,
    options: ContainerStartOptions,
  ) {
    return parseRecoveryContent(
      await this.runRecoveryReader(
        containerId,
        recoveryReaderArgs('read', '/workspace', path, version),
        options,
      ),
      path,
    );
  }

  async readFile(containerId: string, path: string): Promise<string> {
    const buf = await this.client.readFile(containerId, path);
    return buf.toString('utf-8');
  }

  async readFileBinary(containerId: string, path: string): Promise<Buffer> {
    return this.client.readFile(containerId, path);
  }

  async extractManagedOutput(
    containerId: string,
    staging: string,
    output: ArtifactOutput,
  ): Promise<void> {
    const result = await this.client.exec(containerId, [
      'python3',
      '-c',
      SANDBOX_OUTPUT_INVENTORY,
      String(output.limits.maxFiles),
      String(output.limits.maxFileBytes),
      String(output.limits.maxTotalBytes),
    ]);
    if (result.exitCode !== 0) throw new Error('artifact-inventory-unavailable');
    let inventory: unknown;
    try {
      inventory = JSON.parse(result.stdout);
    } catch {
      throw new Error('artifact-invalid-inventory');
    }
    await extractManagedSandboxOutput(
      inventory,
      (name) => this.client.readFile(containerId, name),
      staging,
      output,
    );
  }

  async extractDirectoryFromContainer(
    containerId: string,
    containerPath: string,
    hostPath: string,
    excludes?: string[],
    options?: DirectoryExtractionOptions,
  ): Promise<void> {
    assertDirectoryExtractionCurrent(options);
    // Azure may suspend a retained workspace while its settled worker is idle.
    // Resume the same sandbox; do not provision or restart an agent to copy files.
    await this.client.resume(containerId, {
      assertCurrent: () => assertDirectoryExtractionCurrent(options),
    });
    assertDirectoryExtractionCurrent(options);
    options?.onExportStarted?.();
    mkdirSync(hostPath, { recursive: true });
    if (!options) removeStaleSyncStagingDirs(hostPath);

    const rootPath = normalizeSandboxPath(containerPath);
    const stagingBase = `.autopod-extract-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    // A late collector must never write into the current recovery directory,
    // or remove staging that belongs to another in-flight extraction.
    const stagingPath = options
      ? mkdtempSync(join(dirname(hostPath), '.autopod-owned-extract-'))
      : join(hostPath, stagingBase);
    mkdirSync(stagingPath, { recursive: true });

    try {
      if (rootPath === '/workspace') {
        await exportSandboxWorkspace(
          this.client,
          containerId,
          rootPath,
          stagingPath,
          options,
          this.logger,
          excludes,
        );
      } else {
        await this.extractSandboxPath(containerId, rootPath, rootPath, stagingPath, excludes);
      }
      assertDirectoryExtractionCurrent(options);
      options?.onExportStep?.('host mirror');
      mirrorStagedDirectory(stagingPath, hostPath, excludes, options ? undefined : stagingBase);
    } finally {
      try {
        rmSync(stagingPath, { recursive: true, force: true });
      } catch (err) {
        this.logger.warn({ err, stagingPath }, 'Sandbox extraction staging cleanup failed');
      }
    }
  }

  async getStatus(containerId: string): Promise<'running' | 'stopped' | 'deleted' | 'unknown'> {
    try {
      return await this.client.getStatus(containerId);
    } catch (err) {
      this.logger.debug({ err, sandboxId: containerId }, 'Sandbox getStatus failed — unknown');
      return 'unknown';
    }
  }

  async execInContainer(
    containerId: string,
    command: string[],
    options?: ExecOptions,
  ): Promise<ExecResult> {
    if (this.managedDatabase)
      assertFinalizationResourceAvailable(this.managedDatabase, containerId);
    if (options?.maxOutputBytes !== undefined && this.client.supportsBoundedExec !== true)
      throw new AutopodError(
        'Bounded buffered exec output is unavailable on this backend',
        'EXEC_OUTPUT_BOUND_UNSUPPORTED',
        409,
      );
    const native = toSandboxExecOptions(options);
    const result = await this.client.exec(
      containerId,
      command,
      options?.maxOutputBytes === undefined
        ? native
        : { ...native, maxOutputBytes: options.maxOutputBytes },
    );
    return { stdout: result.stdout, stderr: result.stderr, exitCode: result.exitCode };
  }

  async execRetainedSandbox(
    containerId: string,
    command: string[],
    options: { assertCurrent(): void; cwd?: string; user?: string },
  ): Promise<ExecResult> {
    if (this.client.supportsBoundedExec !== true)
      throw new AutopodError(
        'Observed retained Sandbox exec is unavailable',
        'EXEC_OUTPUT_BOUND_UNSUPPORTED',
        409,
      );
    const assertCurrent = () => {
      options.assertCurrent();
      if (this.managedDatabase)
        assertFinalizationResourceAvailable(this.managedDatabase, containerId);
    };
    const result = await retainedMutation(assertCurrent, () =>
      this.client.exec(containerId, command, {
        cwd: options.cwd,
        user: options.user,
        timeoutMs: RETAINED_SANDBOX_MUTATION_TIMEOUT_MS,
        maxOutputBytes: 32 * 1024,
        singleAttempt: true,
        rejectRedirect: true,
        beforeSend: assertCurrent,
      }),
    );
    if (!isObservedExitCode(result.exitCode))
      throw new AutopodError('Retained Sandbox exec exit unverified', 'EXEC_EXIT_UNVERIFIED', 409);
    return result;
  }

  async execObserved(
    containerId: string,
    command: string[],
    options: ExecOptions,
    requireStartedChild = false,
  ): Promise<ExecResult> {
    const assertCurrent = () => {
      options.assertCurrent?.();
      if (this.managedDatabase)
        assertFinalizationResourceAvailable(this.managedDatabase, containerId);
    };
    return runSandboxObservedExec(
      this.client,
      containerId,
      command,
      { ...options, assertCurrent },
      requireStartedChild,
    );
  }

  getSandboxFactsArtifactObserver(containerId: string): SandboxFactsArtifactObserver {
    return (path, assertCurrent) => this.observeFactsArtifact(containerId, path, assertCurrent);
  }

  async observeFactsArtifact(
    containerId: string,
    path: string,
    assertCurrent: () => void,
  ): Promise<SandboxFactsArtifactProof> {
    assertCurrent();
    const command = sandboxFactsArtifactCommand(path);
    if (!command || this.client.supportsBoundedExec !== true) return { kind: 'unavailable' };
    // Let execution errors reach the Facts infrastructure handler with their
    // dispatch evidence intact. Unavailable proof also has non-transport causes.
    const result = await this.execObserved(
      containerId,
      command,
      {
        cwd: '/',
        timeout: FACTS_ARTIFACT_TIMEOUT_MS,
        maxOutputBytes: FACTS_ARTIFACT_OUTPUT_BYTES,
        assertCurrent,
      },
      true,
    );
    return sandboxFactsArtifactProof(result);
  }

  async execStreaming(
    containerId: string,
    command: string[],
    options?: ExecOptions,
  ): Promise<StreamingExecResult> {
    if (this.managedDatabase)
      assertFinalizationResourceAvailable(this.managedDatabase, containerId);
    let sandboxOptions = toSandboxExecOptions(options);
    if (options?.assertObservedProcessOwner) {
      const assertQualified = () => {
        const qualified =
          this.supportsExecRecovery &&
          this.client.execStream &&
          this.client.hasOrdinaryCodexReceiptQualification?.(containerId);
        if (qualified !== true)
          throw new AutopodError(
            'Ordinary Sandbox Codex exit receipts require supervisor qualification for the exact admitted image and backend; Codex was not dispatched.',
            'SANDBOX_CODEX_EXIT_RECEIPT_UNQUALIFIED',
            409,
          );
      };
      assertQualified();
      const assertOwnerBeforeSend = sandboxOptions?.beforeSend;
      sandboxOptions = {
        ...sandboxOptions,
        beforeSend: () => {
          assertOwnerBeforeSend?.();
          assertQualified();
        },
      };
    }
    if (options?.onProcessCreated && !this.supportsExecRecovery)
      throw new Error('Recoverable native Goal processes are unavailable on this backend');

    if (this.client.execStream) {
      return this.streamNative(containerId, command, sandboxOptions);
    }
    throw new Error(
      'Sandbox streaming exec is not supported by the Azure Sandboxes data plane yet. Buffered exec is available for short commands, but agent runtimes and terminals require native streaming/TTY support.',
    );
  }

  get supportsExecRecovery(): boolean {
    return this.client.supportsExecRecovery === true && !!this.client.terminateRecordedExec;
  }

  async terminateRecordedExec(identity: NativeGoalProcessIdentity): Promise<number> {
    if (!this.supportsExecRecovery || !this.client.terminateRecordedExec)
      throw new Error('Recoverable native Goal processes are unavailable on this backend');
    return this.client.terminateRecordedExec(identity);
  }

  async attachTerminal(
    containerId: string,
    options: TerminalSessionOptions,
  ): Promise<TerminalSession> {
    if (this.managedDatabase)
      assertFinalizationResourceAvailable(this.managedDatabase, containerId);
    if (!this.client.attachTerminal) {
      throw new Error(
        'Sandbox interactive terminal is not supported by this data-plane client (no exec-stream TTY support).',
      );
    }
    // The platform auto-suspends idle sandboxes (memory snapshot after ~15 min),
    // which a human workspace session will routinely hit. resume() is idempotent —
    // it early-returns when the sandbox is already Running.
    options.assertCurrent?.();
    await this.client.resume(containerId, { assertCurrent: options.assertCurrent });
    options.assertCurrent?.();
    // Mirror the Docker terminal: cd into the workspace, then prefer a persistent
    // tmux session ("new-session -A -s main" creates or reattaches, so WebSocket
    // reconnects resume where the user left off) and fall back to a login bash.
    // The `\;` stays literal in the wrapper script so tmux (not the shell) parses
    // it as its command separator. The one-liner is staged as an executable
    // wrapper because the exec-stream `command` is `execve`d literally.
    const shellCommand =
      'cd /workspace 2>/dev/null; ' +
      'command -v tmux >/dev/null 2>&1 && ' +
      'exec tmux new-session -A -s main \\; set -g mouse on || ' +
      'exec /bin/bash -l';
    return this.client.attachTerminal(containerId, {
      assertCurrent: options.assertCurrent,
      cols: options.cols,
      rows: options.rows,
      shellCommand,
      env: { COLUMNS: String(options.cols), LINES: String(options.rows) },
    });
  }

  async exposePort(
    containerId: string,
    port: number,
    options?: ExposePortOptions,
  ): Promise<ExposedPort> {
    if (this.managedDatabase)
      assertFinalizationResourceAvailable(this.managedDatabase, containerId);
    if (!this.client.addPort) {
      throw new Error('Sandbox port exposure is not supported by this data-plane client.');
    }
    let auth: SandboxPortAuth | undefined;
    if (options?.anonymous) {
      auth = { mode: 'anonymous' };
    } else if (options?.entraEmails) {
      const tenantId = process.env.ENTRA_TENANT_ID ?? process.env.AUTOPOD_TENANT_ID;
      if (!tenantId || !options.entraEmails.length)
        throw new Error('Configure the daemon Entra tenant and preview email allowlist first.');
      auth = { mode: 'entra', emails: options.entraEmails, tenantId };
    }
    options?.assertCurrent?.();
    const exposed = await this.client.addPort(containerId, port, auth, options?.assertCurrent);
    return { port: exposed.port, url: exposed.url };
  }

  async unexposePort(containerId: string, port: number): Promise<void> {
    if (this.managedDatabase)
      assertFinalizationResourceAvailable(this.managedDatabase, containerId);
    if (!this.client.removePort) throw new Error('Sandbox port removal is not supported.');
    await this.client.removePort(containerId, port);
  }

  /** Native streaming path — pipe SDK chunks into stdout/stderr streams. */
  private streamNative(
    containerId: string,
    command: string[],
    options: SandboxExecOptions = {},
  ): StreamingExecResult {
    const stdout = new Readable({ read() {} });
    const stderr = new Readable({ read() {} });
    let streamsFinalized = false;
    const finalizeStreams = (): void => {
      if (streamsFinalized) return;
      streamsFinalized = true;
      if (!stdout.destroyed && !stdout.readableEnded) stdout.push(null);
      if (!stderr.destroyed && !stderr.readableEnded) stderr.push(null);
    };
    let cancelled = false;
    let cancelRemote: (() => Promise<void>) | null = null;
    let resolveCancelReady: ((cancel: () => Promise<void>) => void) | null = null;
    const cancelReady = new Promise<() => Promise<void>>((resolve) => {
      resolveCancelReady = resolve;
    });
    let writeRemoteStdin: ((data: Buffer) => void) | null = null;
    const pendingStdin: Buffer[] = [];
    const stdin =
      options.stdin === true
        ? new Writable({
            write(chunk: Buffer | string, _encoding, callback) {
              const data = Buffer.isBuffer(chunk) ? Buffer.from(chunk) : Buffer.from(chunk);
              if (writeRemoteStdin) {
                writeRemoteStdin(data);
              } else {
                pendingStdin.push(data);
              }
              callback();
            },
          })
        : undefined;
    const streamOptions: SandboxExecOptions = {
      ...options,
      beforeSend: () => {
        options.beforeSend?.();
        if (cancelled) throw new Error('Sandbox exec cancelled before dispatch');
      },
      onCancelReady: (cancel) => {
        cancelRemote = cancel;
        resolveCancelReady?.(cancel);
        resolveCancelReady = null;
      },
      onStdinWriter: stdin
        ? (write) => {
            writeRemoteStdin = write;
            while (pendingStdin.length > 0) {
              const data = pendingStdin.shift();
              if (data) write(data);
            }
          }
        : undefined,
    };

    const exitCode = (async () => {
      let code: number | undefined;
      try {
        // biome-ignore lint/style/noNonNullAssertion: guarded by caller (execStream defined)
        for await (const chunk of this.client.execStream!(containerId, command, streamOptions)) {
          if (isObservedExitCode(chunk.exitCode)) code = chunk.exitCode;
          if (cancelled) break;
          if (chunk.stdout) stdout.push(chunk.stdout);
          if (chunk.stderr) stderr.push(chunk.stderr);
        }
      } catch (err) {
        // kill() may already have finalized the public streams while remote
        // cancellation was still unwinding the async iterator. Never write a
        // cancellation diagnostic after EOF — the rejected kill promise carries
        // the same error to the caller.
        if (!streamsFinalized && !stderr.destroyed && !stderr.readableEnded) {
          stderr.push(String(err instanceof Error ? err.message : err));
        }
        if (code === undefined) {
          if (err instanceof ExecNotDispatchedError) throw err;
          throw unverifiedExecExit(err, cancelled);
        }
      } finally {
        finalizeStreams();
      }
      if (code === undefined) throw unverifiedExecExit(undefined, cancelled);
      return code;
    })();

    void exitCode.catch(() => {});

    return {
      stdout,
      stderr,
      stdin,
      exitCode,
      kill: async () => {
        cancelled = true;
        stdin?.destroy();
        try {
          const cancel =
            cancelRemote ?? (await Promise.race([cancelReady, exitCode.then(() => null)]));
          if (cancel) await cancel();
        } finally {
          finalizeStreams();
        }
      },
    };
  }

  private async uploadVolumes(
    sandboxId: string,
    volumes: NonNullable<ContainerSpawnConfig['volumes']>,
  ): Promise<void> {
    for (const [index, volume] of volumes.entries()) {
      if (!existsSync(volume.host)) {
        this.logger.debug(
          { sandboxId, hostPath: volume.host, containerPath: volume.container },
          'Skipping missing sandbox volume source',
        );
        continue;
      }
      await this.uploadPath(
        sandboxId,
        volume.host,
        volume.container,
        index,
        !(volume.container === INPUTS_CONTAINER_DIR && volume.readOnly),
      );
    }
  }

  private async uploadPath(
    sandboxId: string,
    hostPath: string,
    containerPath: string,
    volumeIndex: number,
    workspaceExclusions = true,
    assertCurrent?: () => void,
  ): Promise<void> {
    const stat = lstatSync(hostPath);
    if (assertCurrent && !stat.isDirectory())
      throw new Error('Retained Sandbox upload store changed');
    if (stat.isDirectory()) {
      const startedAt = Date.now();
      const safeSandboxId = sandboxId.replace(/[^A-Za-z0-9_-]/g, '-');
      const archivePath = `/tmp/.autopod-volume-${safeSandboxId}-${volumeIndex}.tar.gz`;
      const archiveParts: string[] = [];
      let archiveBytes = 0;
      let entries = 0;

      // A volume can be a multi-gigabyte repository store. The archive lives on
      // disk and uploads one chunk at a time, and only a few are in flight, so
      // neither daemon memory nor temporary disk grows with the number of pods.
      await this.volumeUploads.run(async () => {
        const archive = await this.createVolumeArchive(
          hostPath,
          containerPath,
          workspaceExclusions,
        );
        try {
          archiveBytes = archive.bytes;
          entries = archive.entries;
          const file = await open(archive.path, 'r');
          try {
            for (
              let offset = 0, part = 0;
              offset < archive.bytes;
              offset += this.volumeUploadChunkBytes, part++
            ) {
              const end = Math.min(offset + this.volumeUploadChunkBytes, archive.bytes);
              const partPath =
                archive.bytes <= this.volumeUploadChunkBytes
                  ? archivePath
                  : `${archivePath}.part-${part.toString().padStart(4, '0')}`;
              const content = await readArchiveChunk(file, offset, end - offset);
              if (assertCurrent)
                await retainedMutation(assertCurrent, () =>
                  this.client.writeFile(sandboxId, partPath, content, {
                    beforeSend: assertCurrent,
                    singleAttempt: true,
                    rejectRedirect: true,
                  }),
                );
              else await this.client.writeFile(sandboxId, partPath, content);
              archiveParts.push(partPath);
            }
          } finally {
            await file.close();
          }
        } finally {
          archive.dispose();
        }
      });

      const command = [
        'sh',
        '-c',
        [
          'destination=$1; archive=$2; shift 2',
          'mkdir -p -- "$destination" || exit $?',
          'if [ "$#" -eq 1 ] && [ "$1" = "$archive" ]; then source=$archive; else cat -- "$@" > "$archive" || exit $?; source=$archive; fi',
          'tar -xzf "$source" -C "$destination"; status=$?',
          'rm -f -- "$archive" "$@"',
          'exit $status',
        ].join('; '),
        'autopod-volume-extract',
        normalizeSandboxPath(containerPath),
        archivePath,
        ...archiveParts,
      ];
      const extraction = assertCurrent
        ? await this.execRetainedSandbox(sandboxId, command, { user: 'root', assertCurrent })
        : await this.client.exec(sandboxId, command, {
            user: 'root',
            timeoutMs: SANDBOX_VOLUME_EXTRACT_TIMEOUT_MS,
          });
      if (extraction.exitCode !== 0) {
        throw new Error(
          `Sandbox volume extraction failed for ${containerPath} (exit ${extraction.exitCode}): ${(
            extraction.stderr || extraction.stdout
          ).slice(0, 500)}`,
        );
      }

      this.logger.info(
        {
          sandboxId,
          hostPath,
          containerPath,
          entries,
          archiveBytes,
          uploadRequests: archiveParts.length,
          durationMs: Date.now() - startedAt,
        },
        'Uploaded sandbox volume as bulk archive',
      );
      return;
    }
    if (stat.isSymbolicLink()) {
      const target = readlinkSync(hostPath);
      await this.client.writeFile(sandboxId, containerPath, Buffer.from(target, 'utf-8'));
      return;
    }
    if (stat.isFile()) {
      await this.client.writeFile(sandboxId, containerPath, await readFile(hostPath));
    }
  }

  private async createVolumeArchive(
    hostPath: string,
    containerPath: string,
    workspaceExclusions: boolean,
  ): Promise<SandboxVolumeArchive> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await createSandboxVolumeArchive(hostPath, workspaceExclusions, {
          directory: this.volumeArchiveDirectory,
          maxBytes: this.volumeArchiveMaxBytes,
          containerPath,
        });
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (
          attempt >= SANDBOX_VOLUME_ARCHIVE_ATTEMPTS ||
          (code !== 'ENOENT' && code !== 'ESTALE')
        ) {
          throw err;
        }
        this.logger.warn(
          { hostPath, attempt, code },
          'Sandbox volume changed during archive traversal; retrying from scratch',
        );
      }
    }
  }

  private async extractSandboxPath(
    sandboxId: string,
    rootPath: string,
    currentPath: string,
    stagingPath: string,
    excludes?: string[],
  ): Promise<void> {
    const listing = await this.client.listFiles(sandboxId, currentPath);

    for (const entry of listing.entries) {
      const entryPath = normalizeSandboxPath(entry.path || posix.join(currentPath, entry.name));
      const relPath = normalizeExtractPath(posix.relative(rootPath, entryPath));
      if (!relPath || isExcludedPath(relPath, excludes)) continue;

      const target = join(stagingPath, ...relPath.split('/'));
      if (entry.isDirectory) {
        mkdirSync(target, { recursive: true });
        await this.extractSandboxPath(sandboxId, rootPath, entryPath, stagingPath, excludes);
        const mode = sandboxFileMode(entry.mode);
        if (mode !== undefined) chmodSync(target, mode);
        continue;
      }

      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, await this.client.readFile(sandboxId, entryPath));
      const mode = sandboxFileMode(entry.mode);
      if (mode !== undefined) chmodSync(target, mode);
    }
  }
}

interface SandboxVolumeArchive {
  /** Temporary host file holding the gzip-compressed tar archive. */
  path: string;
  bytes: number;
  entries: number;
  /** Remove the temporary archive. */
  dispose(): void;
}

type TarHeaders = Parameters<TarPack['entry']>[0];

async function readArchiveChunk(file: FileHandle, offset: number, length: number): Promise<Buffer> {
  const content = Buffer.allocUnsafe(length);
  for (let filled = 0; filled < length; ) {
    const { bytesRead } = await file.read(content, filled, length - filled, offset + filled);
    if (bytesRead === 0) throw new Error('Sandbox volume archive ended before its recorded size');
    filled += bytesRead;
  }
  return content;
}

async function createSandboxVolumeArchive(
  rootPath: string,
  workspaceExclusions: boolean,
  options: { directory: string; maxBytes: number; containerPath: string },
): Promise<SandboxVolumeArchive> {
  const directory = mkdtempSync(join(options.directory, 'autopod-sandbox-volume-'));
  const archivePath = join(directory, 'volume.tar.gz');
  const pack = tarPack();
  let bytes = 0;
  let entries = 0;
  let storeFailure: unknown;

  const limit = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      bytes += chunk.byteLength;
      if (bytes > options.maxBytes) {
        callback(
          new AutopodError(
            `Sandbox volume ${options.containerPath} exceeds the ${options.maxBytes}-byte archive limit. A repository store this large usually needs Git maintenance; set SANDBOX_VOLUME_MAX_ARCHIVE_BYTES to raise the limit for a genuinely large repository.`,
            'SANDBOX_VOLUME_TOO_LARGE',
            413,
          ),
        );
        return;
      }
      callback(null, chunk);
    },
  });
  // Written to disk as it is produced: the archive never resides in daemon memory.
  const stored = pipeline(
    pack,
    createGzip({ level: 1 }),
    limit,
    createWriteStream(archivePath, { mode: 0o600 }),
  );
  // Settles as soon as the archive cannot be stored, including while traversal
  // still waits for a tar entry that will no longer be flushed.
  const storeFailed = stored.then(
    () => new Promise<never>(() => {}),
    (err: unknown) => {
      storeFailure = err ?? new Error('Sandbox volume archive could not be stored');
      throw storeFailure;
    },
  );
  storeFailed.catch(() => {});

  async function addPath(hostPath: string, archivePath: string): Promise<void> {
    if (storeFailure) throw storeFailure;
    const stat = lstatSync(hostPath);
    const common: TarHeaders = {
      name: archivePath,
      mode: stat.mode & 0o777,
      uid: SANDBOX_ARCHIVE_UID,
      gid: SANDBOX_ARCHIVE_GID,
      mtime: stat.mtime,
    };

    if (stat.isDirectory()) {
      await addTarEntry(pack, { ...common, type: 'directory' });
      entries++;
      for (const entry of readdirSync(hostPath).sort()) {
        if (workspaceExclusions && shouldSkipUploadedVolumeEntry(hostPath, entry)) continue;
        await addPath(join(hostPath, entry), posix.join(archivePath, entry));
      }
      return;
    }

    if (stat.isSymbolicLink()) {
      await addTarEntry(pack, {
        ...common,
        type: 'symlink',
        linkname: readlinkSync(hostPath),
      });
      entries++;
      return;
    }

    if (stat.isFile()) {
      await addTarEntry(
        pack,
        { ...common, type: 'file', size: stat.size },
        await readFile(hostPath),
      );
      entries++;
    }
  }

  const traversed = (async () => {
    for (const entry of readdirSync(rootPath).sort()) {
      if (workspaceExclusions && shouldSkipUploadedVolumeEntry(rootPath, entry)) continue;
      await addPath(join(rootPath, entry), entry);
    }
  })();

  try {
    await Promise.race([traversed, storeFailed]);
    pack.finalize();
    await stored;
    return {
      path: archivePath,
      bytes,
      entries,
      dispose: () => rmSync(directory, { recursive: true, force: true }),
    };
  } catch (err) {
    pack.destroy(err instanceof Error ? err : new Error(String(err)));
    await stored.catch(() => {});
    // A traversal still unwinding after a storage failure has nothing left to report.
    traversed.catch(() => {});
    rmSync(directory, { recursive: true, force: true });
    throw err;
  }
}

function addTarEntry(pack: TarPack, headers: TarHeaders, content?: Buffer): Promise<void> {
  return new Promise((resolve, reject) => {
    const callback = (err?: Error | null) => {
      if (err) reject(err);
      else resolve();
    };
    const entry =
      content === undefined
        ? pack.entry(headers, callback)
        : pack.entry(headers, content, callback);
    // The callback reports the failure. An archive aborted while this entry is
    // still being flushed also destroys the entry stream, and its 'error' event
    // would otherwise be an uncaught exception.
    entry.on('error', () => {});
  });
}

function assertRegistryQualifiedImage(image: string): void {
  if (isRegistryQualifiedImage(image)) return;
  throw new Error(
    `Sandbox execution requires a registry-qualified OCI image, got "${image}". Build and push a warm image to ACR, then store the ACR tag in profile.warmImageTag.`,
  );
}

function isRegistryQualifiedImage(image: string): boolean {
  const [firstComponent = ''] = image.split('/');
  return image.includes('/') && (firstComponent.includes('.') || firstComponent.includes(':'));
}

function toSandboxExecOptions(options?: ExecOptions): SandboxExecOptions | undefined {
  if (!options) return undefined;
  return {
    beforeSend: options.assertCurrent,
    ...(options.fenceBufferedReplay && { fenceBufferedReplay: true, rejectRedirect: true }),
    cwd: options.cwd,
    timeoutMs: options.timeout,
    user: options.user,
    env: options.env,
    stdin: options.stdin,
    onProcessCreated: options.onProcessCreated,
    onProcessStarted: options.onProcessStarted,
    ...(options.assertObservedProcessOwner && {
      assertObservedProcessOwner: options.assertObservedProcessOwner,
    }),
  };
}

export function sandboxEgressRefreshPayload(
  mode: ContainerSpawnConfig['networkPolicyMode'],
  allowedHosts: string[] = [],
): string {
  return JSON.stringify({ sandboxEgressPolicy: egressPolicyForMode(mode, allowedHosts) });
}

function parseSandboxEgressRefresh(script: string): ReturnType<typeof egressPolicyForMode> | null {
  try {
    const parsed = JSON.parse(script) as { sandboxEgressPolicy?: unknown };
    const policy = parsed.sandboxEgressPolicy as ReturnType<typeof egressPolicyForMode> | undefined;
    if (
      policy &&
      (policy.defaultAction === 'Allow' || policy.defaultAction === 'Deny') &&
      Array.isArray(policy.hostRules)
    ) {
      return policy;
    }
  } catch {
    // Docker firewall scripts are not JSON; fall back to the last known policy.
  }
  return null;
}

function shouldSkipUploadedVolumeEntry(parent: string, entry: string): boolean {
  return (
    (entry === 'node_modules' && !lstatSync(join(parent, entry)).isSymbolicLink()) ||
    entry.startsWith('.autopod-sync-') ||
    entry.startsWith('.autopod-extract-')
  );
}

function pathExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

function isSandboxNotFound(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const candidate = error as { statusCode?: unknown; status?: unknown; code?: unknown };
  return (
    candidate.statusCode === 404 ||
    candidate.status === 404 ||
    candidate.code === 'NotFound' ||
    candidate.code === 'ResourceNotFound'
  );
}

function managedControlFileError(phase: 'payload' | 'ready', error: unknown): Error {
  const status = error instanceof AutopodError ? error.statusCode : null;
  const category =
    status !== null && [400, 401, 403, 404, 409, 429, 500, 502, 503, 504].includes(status)
      ? `http-${status}`
      : 'other';
  return new Error(`managed-codex-follow-up-file-${phase}-${category}`);
}

function normalizeExtractPath(pathname: string): string {
  return pathname.split('/').filter(Boolean).join('/');
}

function normalizeSandboxPath(pathname: string): string {
  const normalized = pathname.split('/').filter(Boolean).join('/');
  return normalized ? `/${normalized}` : '/';
}

function sandboxFileMode(value: string | undefined): number | undefined {
  if (value === undefined || !/^\d{1,3}$/.test(value)) return undefined;
  const mode = Number(value);
  return Number.isSafeInteger(mode) && mode >= 0 && mode <= 0o777 ? mode : undefined;
}

function removeStaleSyncStagingDirs(hostPath: string): void {
  for (const entry of readdirSync(hostPath)) {
    if (entry.startsWith('.autopod-sync-') || entry.startsWith('.autopod-extract-')) {
      rmSync(join(hostPath, entry), { recursive: true, force: true });
    }
  }
}

function collectRelativeEntries(
  root: string,
  excludes?: string[],
  skipTopLevel?: string,
): string[] {
  const entries: string[] = [];

  function walk(relativeDir: string): void {
    const absoluteDir = relativeDir ? join(root, relativeDir) : root;
    for (const dirent of readdirSync(absoluteDir, { withFileTypes: true })) {
      const relPath = relativeDir ? `${relativeDir}/${dirent.name}` : dirent.name;
      const topLevel = relPath.split('/')[0];
      if (topLevel === skipTopLevel || isExcludedPath(relPath, excludes)) {
        continue;
      }
      entries.push(relPath);
      if (dirent.isDirectory() && !dirent.isSymbolicLink()) {
        walk(relPath);
      }
    }
  }

  walk('');
  return entries;
}

function mirrorStagedDirectory(
  stagingPath: string,
  hostPath: string,
  excludes?: string[],
  stagingBase?: string,
): void {
  for (const entry of readdirSync(stagingPath)) {
    cpSync(join(stagingPath, entry), join(hostPath, entry), {
      recursive: true,
      force: true,
      errorOnExist: false,
      dereference: false,
      verbatimSymlinks: true,
      preserveTimestamps: true,
    });
  }

  const hostEntries = collectRelativeEntries(hostPath, excludes, stagingBase).sort(
    (a, b) => b.length - a.length,
  );
  for (const relPath of hostEntries) {
    if (!pathExists(join(stagingPath, relPath))) {
      rmSync(join(hostPath, relPath), { recursive: true, force: true });
    }
  }
}
