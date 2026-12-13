import { createHash, randomUUID } from 'node:crypto';
import { request as httpsRequest } from 'node:https';
import { setTimeout as abortableSleep } from 'node:timers/promises';
import {
  AutopodError,
  CONTAINER_HOME_DIR,
  CONTAINER_USER,
  type NativeGoalProcessIdentity,
  type RuntimeInventoryExactObservation,
} from '@autopod/shared';
import { DefaultAzureCredential } from '@azure/identity';
import type { Logger } from 'pino';
import type {
  ContainerStartOptions,
  RetainedSandboxCreate,
} from '../interfaces/container-manager.js';
import {
  ExecNotDispatchedError,
  isObservedExitCode,
  unverifiedExecExit,
} from './exec-exit-evidence.js';
import type {
  CreateSandboxOptions,
  SandboxApiClient,
  SandboxDescriptor,
  SandboxDirListing,
  SandboxEgressPolicy,
  SandboxExecChunk,
  SandboxExecOptions,
  SandboxExecResult,
  SandboxExposedPort,
  SandboxFileInfo,
  SandboxFileWriteOptions,
  SandboxPortAuth,
  SandboxRegistryCredentials,
  SandboxResourceAllocation,
  SandboxSnapshot,
  SandboxStatus,
  SandboxTerminalOptions,
  SandboxTerminalSession,
} from './sandbox-api-client.js';
import { SandboxInfrastructureError } from './sandbox-api-client.js';
import {
  SANDBOX_GOAL_SUPERVISOR_ENV,
  sandboxGoalExit,
  sandboxGoalInput,
  sandboxGoalProcess,
  sandboxGoalRoot,
  sandboxGoalSupervisor,
  sandboxProcessExit,
} from './sandbox-goal-process.js';
import { sandboxCleanupExit, sandboxStreamCleanupError } from './sandbox-stream-cleanup.js';
import { sandboxTierResources } from './sandbox-tiers.js';
import type { SandboxWakeupJournal } from './sandbox-wakeup-journal.js';

const API_VERSION = '2026-02-01-preview';
const ARM_SCOPE = 'https://management.azure.com/.default';
const DATA_SCOPE = 'https://dynamicsessions.io/.default';
const ACR_TOKEN_SCOPE = 'https://containerregistry.azure.net/.default';
const ACR_DOCKER_USERNAME = '00000000-0000-0000-0000-000000000000';
const ACR_EXCHANGE_TIMEOUT_MS = 30_000;
const AZURE_TOKEN_TIMEOUT_MS = 30_000;
const CREATE_REQUEST_TIMEOUT_MS = 5 * 60 * 1000;
const DISK_IMAGE_CREATE_REQUEST_TIMEOUT_MS = 15 * 60 * 1000;
/** Max polls for a freshly-added port's public URL to surface on the sandbox. */
const PORT_URL_POLL_ATTEMPTS = 20;

interface AccessToken {
  token: string;
}

interface TokenCredentialLike {
  getToken(
    scopes: string | string[],
    options?: { abortSignal: AbortSignal },
  ): Promise<AccessToken | null>;
}

type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;
export type ImageDigestResolver = (image: string) => Promise<string | undefined>;

/**
 * Structural mirror of the WHATWG `WebSocket` (Node ≥22 global). The daemon's
 * tsconfig has no DOM lib, and tests need a seam, so we type only what we use.
 */
export interface WebSocketLike {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  onclose: ((event: { code?: number; reason?: string }) => void) | null;
}

/** Only fixed protocol vocabulary may cross the diagnostic boundary. Arbitrary
 * reasons can contain credentials, URLs or terminal controls, even when short. */
function safeExecCloseReason(reason: unknown): string {
  if (typeof reason !== 'string' || reason.length > 64) return '[redacted]';
  const normalized = reason.toLowerCase();
  return [
    '',
    'normal closure',
    'going away',
    'idle timeout',
    'service restart',
    'internal error',
  ].includes(normalized)
    ? normalized
    : '[redacted]';
}

interface ExecStreamTransport {
  operation: 'execStream';
  operationId: string;
  sandboxId: string;
  nativeExecId?: string;
  startSent: boolean;
  errorEvent: boolean;
  closeCode?: number;
  closeReason?: string;
  closeSource?: 'local' | 'remote';
}

export type WebSocketFactory = (url: string, headers: Record<string, string>) => WebSocketLike;

export interface AzureSandboxApiClientConfig {
  observeCompute?: (id: string, response: SandboxResponse | null) => void;
  /** Azure subscription ID. */
  subscriptionId: string;
  /** Resource group hosting the SandboxGroup (Microsoft.App/SandboxGroups). */
  resourceGroup: string;
  /** Azure region for sandbox placement (e.g. "swedencentral"). */
  location: string;
  /** Sandbox group name. Defaults to `autopod-spike` for the prototype. */
  sandboxGroup?: string;
  /** Skip ARM group read/create; use when the identity has data-plane-only RBAC. */
  assumeGroupExists?: boolean;
  /** Use this exact ready disk image; never import, repair or prune the cache. */
  readyDiskImageId?: string;
  /** User-assigned managed identity used by the sandbox group to pull private ACR images. */
  imagePullIdentityResourceId?: string;
  /** Transient registry credentials used for disk-image creation. Prefer managed identity. */
  registryCredentials?: SandboxRegistryCredentials;
  /** Test seam. Defaults to DefaultAzureCredential. */
  credential?: TokenCredentialLike;
  /** Test seam. Defaults to global fetch. */
  fetch?: FetchLike;
  /** Test seam. Defaults to the global WebSocket constructor (Node ≥22). */
  webSocket?: WebSocketFactory;
  /** Resolve mutable image tags to their current manifest digest for persistent disk-image keys. */
  resolveImageDigest?: ImageDigestResolver;
  /** Test seam. Defaults to 3s to match the Python SDK poller. */
  pollIntervalMs?: number;
  resumeTimeoutMs?: number;
  /** Mutating resume response budget, distinct from short GET polling deadlines. */
  resumeRequestTimeoutMs?: number;
  /** Required to submit resume: durable per-resource claims survive daemon replacement. */
  wakeupJournal?: SandboxWakeupJournal;
  assertReleaseAllowed?: (sandboxId: string) => void;
  assertStopAllowed?: (sandboxId: string) => void;
  assertWakeAllowed?: (sandboxId: string) => void;
  assertCreateAllowed?: (podId: string) => void;
  assertExecutionAllowed?: (sandboxId: string) => void;
  /**
   * Retry/backoff for the Azure Sandboxes data-plane rate limiter (HTTP 429,
   * 600 req/min). The platform returns `retryAfterSeconds`; we honor it (clamped
   * to `maxDelayMs`) before retrying, up to `maxAttempts`. Test seam: set
   * `maxDelayMs: 0` to retry instantly.
   */
  retry?: { maxAttempts?: number; maxDelayMs?: number; baseDelayMs?: number };
}

interface DiskImageResponse {
  image?: { base?: string };
  id?: string;
  name?: string;
  labels?: Record<string, string>;
  properties?: {
    labels?: Record<string, string>;
    status?: { state?: string; message?: string };
  };
  status?: { state?: string; message?: string };
}

interface DiskImageListResponse {
  value?: DiskImageResponse[];
  items?: DiskImageResponse[];
  diskImages?: DiskImageResponse[];
}

interface DiskImageKey {
  sourceReference: string;
  name: string;
  sourceImageHash: string;
  sourceDigest: string;
  labels: Record<string, string>;
}

interface SandboxResponse {
  resources?: { cpu?: string; memory?: string };
  egressPolicy?: SandboxEgressPolicy & { rules?: unknown[] };
  labels?: Record<string, string>;
  id?: string;
  state?: string;
  createdAt?: string;
  properties?: { labels?: Record<string, string>; createdAt?: string; state?: string };
  sourcesRef?: { diskImage?: { id?: string } };
  ports?: WireSandboxPort[];
}

interface SandboxListResponse {
  nextLink?: string;
  continuationToken?: string;
  value?: SandboxResponse[];
  items?: SandboxResponse[];
  sandboxes?: SandboxResponse[];
}

function isExactSandboxNotFound(body: unknown): boolean {
  return (
    typeof body === 'object' &&
    body !== null &&
    'title' in body &&
    body.title === 'SandboxNotFound' &&
    'status' in body &&
    body.status === 404
  );
}

function assertConsistentRestartDescriptor(sandbox: SandboxResponse): void {
  const { labels, state, properties } = sandbox;
  const validLabels = (value: Record<string, string> | undefined) =>
    value === undefined ||
    (value !== null &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      ['managedBy', 'podId', 'savedHostRequest', 'executionSpecDigest'].every(
        (key) => value[key] === undefined || typeof value[key] === 'string',
      ));
  if (
    !validLabels(labels) ||
    !validLabels(properties?.labels) ||
    (state !== undefined && typeof state !== 'string') ||
    (properties?.state !== undefined && typeof properties.state !== 'string') ||
    (labels &&
      properties?.labels &&
      ['managedBy', 'podId', 'savedHostRequest', 'executionSpecDigest'].some(
        (key) => labels[key] !== properties.labels?.[key],
      )) ||
    (state !== undefined && properties?.state !== undefined && state !== properties.state)
  ) {
    throw new Error('Conflicting Azure sandbox identity or state');
  }
}

interface ExecResponse {
  stdout?: string;
  output?: string;
  stderr?: string;
  exitCode?: number;
  exit_code?: number;
}

interface WireSandboxFileInfo {
  name?: string;
  path?: string;
  size?: number;
  isDirectory?: boolean;
  isDir?: boolean;
  modifiedAt?: string;
  modifiedTime?: number;
  mode?: string | number;
}

interface WireSandboxDirListing {
  path?: string;
  entries?: WireSandboxFileInfo[];
}

type WirePortAuth =
  | { anonymous: true }
  | { entraId: { enabled: true; emails: string[]; tenantIds: string[] } };

interface WireSandboxPort {
  port?: number;
  hostPort?: number;
  protocol?: string;
  url?: string;
}

export class AzureSandboxApiClient implements SandboxApiClient {
  readonly supportsSandboxCreateBoundary = true;
  readonly supportsExecRecovery = true;
  private readonly config: Required<
    Pick<
      AzureSandboxApiClientConfig,
      'subscriptionId' | 'resourceGroup' | 'location' | 'sandboxGroup' | 'assumeGroupExists'
    >
  > & {
    imagePullIdentityResourceId?: string;
    readyDiskImageId?: string;
    registryCredentials?: SandboxRegistryCredentials;
  };
  private readonly logger: Logger;
  private readonly observeCompute?: AzureSandboxApiClientConfig['observeCompute'];
  private readonly computeGaps = new Set<string>();
  private readonly credential: TokenCredentialLike;
  private readonly fetchFn: FetchLike;
  private readonly webSocketFactory: WebSocketFactory;
  private readonly resolveImageDigest?: ImageDigestResolver;
  private readonly pollIntervalMs: number;
  private readonly resumeTimeoutMs: number;
  private readonly resumeRequestTimeoutMs: number;
  private readonly wakeupJournal?: SandboxWakeupJournal;
  private readonly assertReleaseAllowed?: (sandboxId: string) => void;
  private readonly assertStopAllowed?: (sandboxId: string) => void;
  private readonly assertWakeAllowed?: (sandboxId: string) => void;
  private readonly assertCreateAllowed?: (podId: string) => void;
  private readonly assertExecutionAllowed?: (sandboxId: string) => void;
  private readonly injectedFetch?: FetchLike;
  private readonly creating = new Map<string, number>();
  private readonly disposalConflicts = new Map<string, number>();
  private readonly retryMaxAttempts: number;
  private readonly retryMaxDelayMs: number;
  private readonly retryBaseDelayMs: number;
  private readonly dataEndpoint: string;
  private groupReady: Promise<void> | null = null;
  /** Monotonic counter for unique per-exec streaming wrapper-script paths. */
  private execStreamSeq = 0;
  get readyDiskImageId(): string | undefined {
    return this.config.readyDiskImageId;
  }

  get executionResourceScope(): string {
    return JSON.stringify([
      this.dataEndpoint,
      this.config.subscriptionId.toLowerCase(),
      this.config.resourceGroup.toLowerCase(),
      this.config.sandboxGroup.toLowerCase(),
    ]);
  }

  constructor(config: AzureSandboxApiClientConfig, logger: Logger) {
    this.observeCompute = config.observeCompute;
    if (
      config.readyDiskImageId !== undefined &&
      (!config.assumeGroupExists || !/^[A-Za-z0-9_-]{1,128}$/.test(config.readyDiskImageId))
    )
      throw new Error('sandbox-ready-disk-image-config-invalid');
    this.config = {
      subscriptionId: config.subscriptionId,
      resourceGroup: config.resourceGroup,
      location: config.location,
      sandboxGroup: config.sandboxGroup ?? 'autopod-spike',
      assumeGroupExists: config.assumeGroupExists ?? false,
      readyDiskImageId: config.readyDiskImageId,
      imagePullIdentityResourceId: config.imagePullIdentityResourceId,
      registryCredentials: config.registryCredentials,
    };
    this.logger = logger.child({ component: 'azure-sandbox-api-client' });
    this.credential = config.credential ?? new DefaultAzureCredential();
    this.fetchFn = config.fetch ?? globalThis.fetch.bind(globalThis);
    this.injectedFetch = config.fetch;
    this.assertExecutionAllowed = config.assertExecutionAllowed;
    this.webSocketFactory = config.webSocket ?? defaultWebSocketFactory;
    this.resolveImageDigest = config.resolveImageDigest;
    this.pollIntervalMs = config.pollIntervalMs ?? 3000;
    this.resumeTimeoutMs = config.resumeTimeoutMs ?? 145_000;
    this.resumeRequestTimeoutMs = config.resumeRequestTimeoutMs ?? 60_000;
    this.wakeupJournal = config.wakeupJournal;
    this.assertReleaseAllowed = config.assertReleaseAllowed;
    this.assertStopAllowed = config.assertStopAllowed ?? config.assertReleaseAllowed;
    this.assertWakeAllowed = config.assertWakeAllowed;
    this.assertCreateAllowed = config.assertCreateAllowed;
    this.retryMaxAttempts = config.retry?.maxAttempts ?? 6;
    this.retryMaxDelayMs = config.retry?.maxDelayMs ?? 30_000;
    this.retryBaseDelayMs = config.retry?.baseDelayMs ?? 1000;
    this.dataEndpoint = endpointForRegion(config.location);
    this.logger.info(
      {
        subscriptionId: this.config.subscriptionId,
        resourceGroup: this.config.resourceGroup,
        location: this.config.location,
        sandboxGroup: this.config.sandboxGroup,
        assumeGroupExists: this.config.assumeGroupExists,
        imagePullIdentityConfigured: Boolean(this.config.imagePullIdentityResourceId),
        registryCredentialsConfigured: Boolean(this.config.registryCredentials),
      },
      'Azure Sandbox API client configured',
    );
  }

  /** Prepare the exact immutable managed image before issuing a short-lived worker grant. */
  async prepareManagedImage(image: string): Promise<string> {
    if (!/@sha256:[a-f0-9]{64}$/.test(image)) throw new Error('managed-image-digest-required');
    await this.ensureSandboxGroup();
    const disk = this.config.readyDiskImageId
      ? await this.requireReadyDiskImage(image, this.config.readyDiskImageId)
      : await this.ensureDiskImage(image);
    return requiredId(disk, 'disk image');
  }

  async createRetainedSandbox(
    options: CreateSandboxOptions,
    custody: RetainedSandboxCreate,
  ): Promise<string> {
    custody.assertCurrent();
    const label = managedDigestLabel(`sha256:${custody.requestHash}`);
    return this.createSandboxWithCustody(options, custody, label);
  }

  async createSandbox(options: CreateSandboxOptions): Promise<string> {
    return this.createSandboxWithCustody(options);
  }

  private async createSandboxWithCustody(
    options: CreateSandboxOptions,
    custody?: RetainedSandboxCreate,
    label?: string,
  ): Promise<string> {
    if (options.managedSpecDigest) managedDigestLabel(options.managedSpecDigest);
    const { podId } = options;
    this.assertCreateAllowed?.(podId);
    this.creating.set(podId, (this.creating.get(podId) ?? 0) + 1);
    try {
      await this.ensureSandboxGroup();
      const diskImage = this.config.readyDiskImageId
        ? await this.requireReadyDiskImage(options.image, this.config.readyDiskImageId)
        : await this.ensureDiskImage(options.image);
      const diskImageId = requiredId(diskImage, 'disk image');
      const sandbox = await this.createSandboxFromDiskImage(diskImageId, options, custody, label);
      return requiredId(sandbox, 'sandbox');
    } finally {
      const remaining = (this.creating.get(podId) ?? 1) - 1;
      if (remaining) this.creating.set(podId, remaining);
      else this.creating.delete(podId);
    }
  }

  async findManagedSandbox(podId: string, specDigest: string): Promise<string | null> {
    const encodedDigest = managedDigestLabel(specDigest);
    const response = await this.requestData<
      | SandboxResponse[]
      | {
          value?: SandboxResponse[];
          items?: SandboxResponse[];
          nextLink?: string;
        }
    >('GET', `${this.groupPath()}/sandboxes`);
    // The live preview endpoint returns a plain array; older fixtures use envelopes.
    // A truncated or unknown list shape cannot prove absence.
    if (
      !Array.isArray(response) &&
      (response.nextLink || (!Array.isArray(response.value) && !Array.isArray(response.items)))
    )
      throw new Error('managed-sandbox-discovery-unavailable');
    const items = Array.isArray(response) ? response : (response.value ?? response.items ?? []);
    if (items.some((item) => !item || typeof item !== 'object' || Array.isArray(item)))
      throw new Error('managed-sandbox-discovery-unavailable');
    const matches = items.filter((item) => item.labels?.podId === podId);
    if (
      matches.length > 1 ||
      (matches[0] &&
        matches[0].labels?.executionSpecDigest !== specDigest &&
        matches[0].labels?.executionSpecDigest !== encodedDigest)
    )
      throw new Error('managed-sandbox-identity-conflict');
    return matches[0] ? requiredId(matches[0], 'sandbox') : null;
  }

  /**
   * Group-wide sandbox listing. This is the only way to see sandboxes the
   * daemon's DB no longer references (deleted pod row, cleared `container_id`,
   * or a create whose id was never persisted) — every DB-driven sweep is blind
   * to those, and a leaked sandbox bills cold storage indefinitely.
   *
   * Labels are returned verbatim; callers must gate on `managedBy` themselves,
   * because a sandbox group can legitimately hold objects autopod does not own.
   */
  async listSandboxes(options?: {
    requireComplete: boolean;
    signal?: AbortSignal;
  }): Promise<SandboxDescriptor[]> {
    const response = await this.requestData<SandboxListResponse | SandboxResponse[]>(
      'GET',
      `${this.groupPath()}/sandboxes`,
      {
        okStatuses: options?.requireComplete ? [200] : [200, 404],
        ...(options?.signal && {
          signal: options.signal,
          singleAttempt: true,
          boundedJsonBytes: 2 * 1024 * 1024,
        }),
      },
    );
    const items = Array.isArray(response)
      ? response
      : (response.value ?? response.items ?? response.sandboxes);
    if (
      options?.requireComplete &&
      (!Array.isArray(items) ||
        (!Array.isArray(response) && (response.nextLink || response.continuationToken)))
    )
      throw new Error('Complete sandbox inventory is unavailable');
    if (
      options?.signal &&
      !Array.isArray(response) &&
      [response.value, response.items, response.sandboxes].filter((value) => value !== undefined)
        .length !== 1
    )
      throw new Error('Ambiguous sandbox inventory');
    const sandboxes: SandboxDescriptor[] = [];
    for (const item of items ?? []) {
      if (options?.requireComplete && (typeof item?.id !== 'string' || !item.id))
        throw new Error('Sandbox inventory contains an unidentified resource');
      // An entry without an id is unaddressable — we could neither delete nor
      // attribute it, so drop it rather than surface a half-formed record.
      if (typeof item?.id !== 'string' || item.id.length === 0) {
        this.logger.warn('Skipping listed sandbox without an id');
        continue;
      }
      const createdAt = item.createdAt ?? item.properties?.createdAt;
      const state = item.state ?? item.properties?.state;
      if (options?.signal) assertConsistentRestartDescriptor(item);
      sandboxes.push({
        id: item.id,
        labels: item.labels ?? item.properties?.labels ?? {},
        ...(typeof createdAt === 'string' ? { createdAt } : {}),
        ...(typeof state === 'string' ? { state } : {}),
      });
    }
    return sandboxes;
  }

  async destroy(sandboxId: string): Promise<void> {
    return this.trackRelease(sandboxId, () => this.destroyAndPoll(sandboxId));
  }

  private async trackRelease(sandboxId: string, operation: () => Promise<void>): Promise<void> {
    this.assertExecutionAllowed?.(sandboxId);
    this.disposalConflicts.set(sandboxId, (this.disposalConflicts.get(sandboxId) ?? 0) + 1);
    try {
      await operation();
    } finally {
      const remaining = (this.disposalConflicts.get(sandboxId) ?? 1) - 1;
      if (remaining) this.disposalConflicts.set(sandboxId, remaining);
      else this.disposalConflicts.delete(sandboxId);
    }
  }

  private async destroyAndPoll(sandboxId: string): Promise<void> {
    this.wakeupJournal?.recovery.checkReleaseScope(sandboxId, this.wakeupKey(sandboxId));
    this.wakeupJournal?.assertReleasable(sandboxId);
    await this.requestData('DELETE', `${this.sandboxPath(sandboxId)}`, {
      okStatuses: [200, 202, 204, 404],
      beforeSend: () => {
        this.assertExecutionAllowed?.(sandboxId);
        this.wakeupJournal?.recovery.checkReleaseScope(sandboxId, this.wakeupKey(sandboxId));
        this.assertReleaseAllowed?.(sandboxId);
        this.wakeupJournal?.assertReleasable(sandboxId);
      },
    });
    await this.pollDeleted(() => this.getSandbox(sandboxId), `sandbox ${sandboxId}`);
  }

  async createSnapshot(sandboxId: string, name?: string): Promise<SandboxSnapshot> {
    const response = await this.requestData<SandboxResponse>(
      'POST',
      `${this.sandboxPath(sandboxId)}/snapshot`,
      {
        json: name ? { labels: { name } } : {},
        okStatuses: [200, 201, 202],
        timeoutMs: CREATE_REQUEST_TIMEOUT_MS,
      },
    );
    return { id: requiredId(response, 'snapshot') };
  }

  async createFromSnapshot(snapshotId: string): Promise<string> {
    await this.ensureSandboxGroup();
    this.logger.info({ snapshotId }, 'Creating Azure sandbox from snapshot');
    // Snapshot creates accept only `sourcesRef` — the data plane rejects
    // resources/lifecycle/environment/egress (the snapshot carries them).
    const initial = await this.requestData<SandboxResponse>(
      'PUT',
      `${this.groupPath()}/sandboxes`,
      {
        json: {
          sourcesRef: { snapshot: { id: snapshotId } },
          labels: { purpose: 'autopod-sandbox', managedBy: 'autopod' },
        },
        timeoutMs: CREATE_REQUEST_TIMEOUT_MS,
      },
    );
    const id = requiredId(initial, 'sandbox');
    this.logger.info({ sandboxId: id, snapshotId }, 'Azure sandbox create-from-snapshot accepted');
    const running = await this.pollState(
      () => this.getSandbox(id),
      (sandbox) => sandbox.state === 'Running',
      `sandbox ${id}`,
      (sandbox) => sandbox.state === 'Failed' || sandbox.state === 'Deleting',
    );
    return requiredId(running, 'sandbox');
  }

  async deleteSnapshot(snapshotId: string): Promise<void> {
    await this.requestData('DELETE', `${this.groupPath()}/snapshots/${seg(snapshotId)}`, {
      okStatuses: [200, 202, 204, 404],
    });
  }

  async getResourceAllocation(sandboxId: string): Promise<SandboxResourceAllocation> {
    const unknown = { memoryLimitBytes: null, cpuLimit: null };
    const observed = await this.requestData<SandboxResponse>('GET', this.sandboxPath(sandboxId), {
      timeoutMs: 5000,
    }).catch((error) => {
      this.recordCompute(
        sandboxId,
        isStatusError(error, 404) ? null : { id: sandboxId, state: 'Unknown' },
      );
      throw error;
    });
    this.recordCompute(sandboxId, observed);
    if (observed.id !== sandboxId || observed.state !== 'Running') return unknown;
    const memory = /^(\d+)(Mi|Gi)$/.exec(String(observed.resources?.memory));
    const memoryBytes = memory
      ? Number(memory[1]) * (memory[2] === 'Gi' ? 2 ** 30 : 2 ** 20)
      : Number.NaN;
    const cpu = /^(\d+(?:\.\d+)?)(m?)$/.exec(String(observed.resources?.cpu));
    const cpuCount = cpu ? Number(cpu[1]) / (cpu[2] === 'm' ? 1000 : 1) : Number.NaN;
    return {
      memoryLimitBytes: Number.isSafeInteger(memoryBytes) && memoryBytes > 0 ? memoryBytes : null,
      cpuLimit:
        Number.isFinite(cpuCount) && cpuCount > 0 && cpuCount <= Number.MAX_SAFE_INTEGER
          ? cpuCount
          : null,
    };
  }

  async getImageDigest(sandboxId: string): Promise<string | null> {
    const sandbox = await this.requestData<SandboxResponse>('GET', this.sandboxPath(sandboxId), {
      timeoutMs: 5000,
    }).catch((error) => {
      this.recordCompute(
        sandboxId,
        isStatusError(error, 404) ? null : { id: sandboxId, state: 'Unknown' },
      );
      throw error;
    });
    this.recordCompute(sandboxId, sandbox);
    const diskId = sandbox.sourcesRef?.diskImage?.id;
    if (sandbox.id !== sandboxId || sandbox.state !== 'Running' || !diskId) return null;
    const disk = await this.requestData<DiskImageResponse>(
      'GET',
      `${this.groupPath()}/diskimages/${seg(diskId)}`,
      { timeoutMs: 5000 },
    );
    if (disk.id !== diskId || !readyStates.has(diskImageState(disk))) return null;
    const digest = disk.image?.base?.match(/@(?<digest>sha256:[a-f0-9]{64})$/)?.groups?.digest;
    const labels = diskImageLabels(disk);
    // A digest label on an import of a mutable tag is not proof of what was imported.
    if (!digest || labels.managedBy !== 'autopod' || labels.sourceDigest !== digest) return null;
    return digest;
  }

  readonly supportsBoundedExec = true;

  async exec(
    sandboxId: string,
    command: string[],
    options?: SandboxExecOptions,
  ): Promise<SandboxExecResult> {
    const outputLimit = options?.maxOutputBytes;
    const bounded = outputLimit !== undefined;
    const boundedTimeout = options?.timeoutMs ?? 22_000;
    if (
      bounded &&
      (!Number.isSafeInteger(outputLimit) ||
        outputLimit < 1 ||
        outputLimit > 2 * 1024 * 1024 ||
        !Number.isSafeInteger(boundedTimeout) ||
        boundedTimeout < 1 ||
        boundedTimeout > 30_000)
    )
      throw new AutopodError('Invalid sandbox exec bound', 'EXEC_OUTPUT_BOUND_INVALID', 400);
    const commandText = commandToShell(command, options?.env);
    const body: { command: string; workingDirectory?: string; user?: string } = {
      command: commandText,
    };
    if (options?.cwd) body.workingDirectory = options.cwd;
    if (options?.user) body.user = options.user;
    const startedAt = Date.now();
    const operationId = randomUUID();
    let dispatchAttempted = false;
    let responseStatus: number | undefined;
    let responseHeaders: Record<string, string> = {};
    let response: ExecResponse;
    // A fenced POST has a single attempt. Its deadline must remain armed while
    // consuming the body, even if the gateway already sent response headers.
    const deadline =
      !bounded && options?.fenceBufferedReplay && options.timeoutMs
        ? new AbortController()
        : undefined;
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      response = await this.requestData<ExecResponse>(
        'POST',
        `${this.sandboxPath(sandboxId)}/executeShellCommand`,
        {
          json: body,
          // Join the retained adapter operation to the single outbound POST.
          // This is a diagnostic hint, not an idempotency key or execution receipt.
          ...(options?.fenceBufferedReplay && {
            headers: { 'x-ms-client-request-id': operationId },
          }),
          timeoutMs: bounded || deadline ? undefined : options?.timeoutMs,
          signal: deadline?.signal,
          singleAttempt: bounded || options?.singleAttempt || options?.fenceBufferedReplay,
          rejectRedirect: options?.rejectRedirect || options?.fenceBufferedReplay,
          ...(bounded
            ? {
                signal: AbortSignal.timeout(boundedTimeout),
                // JSON escaping can take six wire bytes per decoded byte.
                boundedJsonBytes: 4096 + 6 * outputLimit,
              }
            : {}),
          beforeSend: () => {
            this.assertExecutionAllowed?.(sandboxId);
            options?.beforeSend?.();
            if (deadline) deadlineTimer = setTimeout(() => deadline.abort(), options?.timeoutMs);
            dispatchAttempted = true;
          },
          onResponse: (observed) => {
            responseStatus = observed.status;
            responseHeaders = safeBufferedExecHeaders(observed);
          },
        },
      );
    } catch (cause) {
      const err = deadline?.signal.aborted
        ? new AutopodError('Sandbox execution response timed out', 'AZURE_SANDBOX_TIMEOUT', 504)
        : cause;
      // A lost response cannot establish whether this command ran remotely.
      // Preserve explicit pre-execution refusals; never replay an unknown exit.
      if (options?.fenceBufferedReplay && !dispatchAttempted) {
        if (err instanceof AutopodError && err.code === 'AZURE_AUTH')
          throw new ExecNotDispatchedError('authentication', err);
        // beforeSend may reject the current owner. Do not mask that refusal.
        throw err;
      }
      if (!options?.fenceBufferedReplay) {
        if (err instanceof SandboxInfrastructureError) throw err;
        if (
          err instanceof AutopodError &&
          err.code !== 'AZURE_SANDBOX_TIMEOUT' &&
          err.statusCode < 500
        )
          throw err;
      }
      // Never attach the raw cause: SDK/fetch errors may contain credentials,
      // commands, URLs or response bodies. Persist only fixed-vocabulary evidence.
      const transport = {
        operation: 'exec',
        operationId,
        sandboxId,
        dispatchAttempted,
        failure: bufferedExecFailure(err, dispatchAttempted),
        timeoutMs: options?.timeoutMs ?? null,
        elapsedMs: Math.max(0, Date.now() - startedAt),
        ...(responseStatus !== undefined ? { responseStatus, responseHeaders } : {}),
      };
      this.logger.warn({ transport }, 'Buffered sandbox execution result unverified');
      throw Object.assign(
        new AutopodError(
          options?.fenceBufferedReplay
            ? 'Buffered sandbox command exit was not observed.'
            : `Buffered sandbox execution result was not observed; reconcile before another execution. ${JSON.stringify(transport)}`,
          'EXEC_EXIT_UNVERIFIED',
          409,
        ),
        {
          transport,
          ...(options?.fenceBufferedReplay && {
            command: {
              dispatch: dispatchAttempted
                ? ('attempted' as const)
                : ('not_attempted_proven' as const),
              cause: {
                code:
                  err instanceof SandboxInfrastructureError
                    ? err.code
                    : err instanceof AutopodError && err.code === 'AZURE_SANDBOX_TIMEOUT'
                      ? err.code
                      : responseStatus !== undefined && responseStatus >= 400
                        ? 'AZURE_SANDBOX_HTTP_ERROR'
                        : 'EXEC_EXIT_UNVERIFIED',
                statusCode: responseStatus,
                adapterOperationId: operationId,
              },
            },
          }),
        },
      );
    } finally {
      if (deadlineTimer) clearTimeout(deadlineTimer);
    }
    if (bounded) return boundedExecResult(response, outputLimit);
    const rawExitCode = response?.exitCode ?? response?.exit_code;
    if (rawExitCode === undefined || !Number.isInteger(rawExitCode)) {
      if (options?.fenceBufferedReplay)
        throw Object.assign(
          new AutopodError(
            'Buffered sandbox command exit was not observed.',
            'EXEC_EXIT_UNVERIFIED',
            409,
          ),
          {
            command: {
              dispatch: 'attempted' as const,
              cause: {
                code: 'AZURE_SANDBOX_EXEC_INVALID_RESPONSE',
                statusCode: responseStatus,
                adapterOperationId: operationId,
              },
            },
          },
        );
      throw new AutopodError(
        `Azure Sandboxes exec on ${sandboxId} completed without a valid exit code`,
        'AZURE_SANDBOX_EXEC_INVALID_RESPONSE',
        502,
      );
    }
    return {
      stdout: String(response.stdout ?? response.output ?? ''),
      stderr: String(response.stderr ?? ''),
      exitCode: rawExitCode,
    };
  }

  /**
   * Native streaming exec over the data plane's WebSocket endpoint
   * (`wss://…/sandboxes/{id}/exec/stream`).
   *
   * Wire protocol (mirrors `@azure/containerapps-sandbox` 1.0.0-beta.1's
   * `ExecStreamSession`): the client sends a `{"type":"start","start":{…}}`
   * frame on open, then the server streams `{"type":"stdout"|"stderr","data":
   * "<base64>"}` frames and finishes with `{"type":"exit_code","exitCode":N}`.
   * When requested, stdin is sent with the same base64 `stdin` frames as
   * interactive TTY sessions. The reference SDK sends no `api-version` query
   * parameter on this endpoint.
   */
  async *execStream(
    sandboxId: string,
    command: string[],
    options?: SandboxExecOptions,
  ): AsyncIterable<SandboxExecChunk> {
    if (options?.user) {
      // The start frame has no user field (unlike buffered executeShellCommand).
      throw new AutopodError(
        'Sandbox streaming exec cannot run as a specific user; drop the user option or use buffered exec',
        'AZURE_SANDBOX_EXEC_USER',
        400,
      );
    }

    // The exec-stream `start.command` is a single string the sandbox runtime
    // `execve`s literally as argv[0] — it is NOT shell-interpreted and carries
    // no arguments (confirmed live: a joined `sh -lc '…'` string fails with
    // "executable file not found in $PATH"). To run an arbitrary argv with
    // streaming output we stage the command as an executable wrapper script and
    // exec that single path instead. cwd/env fold into the script + start frame.
    const assertObservedOwner = options?.assertObservedProcessOwner;
    if (assertObservedOwner && !options?.onProcessCreated)
      throw new ExecNotDispatchedError(
        'wrapper-staging',
        new Error('Missing process owner binding'),
      );
    const identity = options?.onProcessCreated
      ? sandboxGoalProcess(sandboxId, randomUUID())
      : undefined;
    let scriptPath: string;
    if (identity) {
      try {
        const root = sandboxGoalRoot(identity);
        const prepared = await this.exec(sandboxId, ['mkdir', '-m', '0700', root], {
          user: 'root',
          beforeSend: options?.beforeSend,
        });
        if (prepared.exitCode !== 0) throw new Error('Sandbox Goal supervisor preparation failed');
        scriptPath = `${root}/supervisor.py`;
        await this.writeFile(
          sandboxId,
          scriptPath,
          Buffer.from(
            sandboxGoalSupervisor(identity, command, options?.cwd, options?.env, options?.stdin),
          ),
          { beforeSend: options?.beforeSend },
        );
        const staged = await this.exec(sandboxId, ['chmod', '0700', scriptPath], {
          user: 'root',
          beforeSend: options?.beforeSend,
        });
        if (staged.exitCode !== 0) throw new Error('Sandbox Goal supervisor staging failed');
        // Bind before obtaining a socket or sending any remote start request.
        options?.onProcessCreated?.(identity);
        assertObservedOwner?.(identity);
      } catch (error) {
        if (assertObservedOwner) throw new ExecNotDispatchedError('wrapper-staging', error);
        throw error;
      }
    } else {
      try {
        scriptPath = await this.stageExecutableWrapper(
          sandboxId,
          streamExecScript(command, options?.cwd),
          options?.beforeSend,
        );
      } catch (error) {
        throw new ExecNotDispatchedError('wrapper-staging', error);
      }
    }
    const pidPath = `${scriptPath}.pid`;
    const transport: ExecStreamTransport = {
      operation: 'execStream',
      operationId: randomUUID(),
      sandboxId: /^[a-zA-Z0-9-]{1,80}$/.test(sandboxId) ? sandboxId : '[redacted]',
      ...(identity ? { nativeExecId: identity.execId } : {}),
      startSent: false,
      errorEvent: false,
    };
    let transportFailure: AutopodError | null = null;
    let localClose = false;
    const transportError = (message: string) =>
      Object.assign(
        new AutopodError(
          `Sandbox streaming exec ${message}; ${JSON.stringify(transport)}`,
          'AZURE_SANDBOX_EXEC_STREAM',
          502,
        ),
        { transport },
      );

    let token: AccessToken;
    try {
      token = await this.getAzureToken(DATA_SCOPE, 'data access token', 'AZURE_AUTH');
    } catch (error) {
      throw new ExecNotDispatchedError('authentication', error);
    }
    const wsUrl = `${this.dataEndpoint.replace(/^https:/, 'wss:')}${this.sandboxPath(
      sandboxId,
    )}/exec/stream`;
    try {
      this.assertExecutionAllowed?.(sandboxId);
      options?.beforeSend?.();
    } catch (error) {
      throw new ExecNotDispatchedError('before-start', error);
    }
    const connect = () => this.webSocketFactory(wsUrl, { Authorization: `Bearer ${token.token}` });
    let socket: WebSocketLike;
    try {
      socket = connect();
    } catch (error) {
      throw new ExecNotDispatchedError('socket-creation', error);
    }
    let startSent = false;
    let observedChildExit: Promise<number | null> | undefined;
    const observeChild = () => {
      if (!identity || !assertObservedOwner) return Promise.resolve(null);
      observedChildExit ??= this.observeChildExit(identity, assertObservedOwner);
      return observedChildExit;
    };
    let verifiedChildExit: number | null = null;
    let cancellation: Promise<void> | null = null;
    const cancelRemote = () => {
      cancellation ??= (async () => {
        try {
          if (!startSent) {
            fail(new ExecNotDispatchedError('before-start', new Error('Sandbox exec cancelled')));
            return;
          }
          if (identity) {
            let exitCode: number;
            if (assertObservedOwner) {
              assertObservedOwner(identity);
              verifiedChildExit ??=
                (await observeChild().catch(() => null)) ??
                (await this.stopObservedChild(identity, assertObservedOwner));
              assertObservedOwner(identity);
              exitCode = verifiedChildExit;
            } else {
              exitCode = await this.terminateRecordedExec(identity);
            }
            exitReceived = true;
            queue.push({ exitCode });
            wake();
            return;
          }
          const termination = await this.exec(
            sandboxId,
            ['sh', '-c', cancelStreamExecScript(pidPath)],
            {
              user: 'root',
              timeoutMs: 5_000,
              singleAttempt: true,
            },
          ).catch(() => undefined);
          if (termination?.exitCode !== 0) {
            throw sandboxStreamCleanupError(termination?.exitCode);
          }
        } finally {
          socket.close();
        }
      })();
      return cancellation;
    };
    const queue: SandboxExecChunk[] = [];
    let failure: Error | null = null;
    let exitReceived = false;
    let closed = false;
    let notify: (() => void) | null = null;
    const wake = () => {
      const pending = notify;
      notify = null;
      pending?.();
    };
    const fail = (err: Error) => {
      failure ??= err;
      wake();
    };
    let inputSequence = 0;
    let inputBytes = 0;
    let inputWrites = Promise.resolve();

    let timeoutFailure: AutopodError | null = null;
    let timedOutExitCode: number | undefined;
    const timeoutTimer = options?.timeoutMs
      ? setTimeout(() => {
          if (failure || exitReceived || closed) return;
          timeoutFailure = new AutopodError(
            `Sandbox streaming exec on ${sandboxId} timed out after ${options.timeoutMs}ms`,
            'AZURE_SANDBOX_TIMEOUT',
            504,
          );
          // Wake the consumer first, but settle bounded cleanup in its catch
          // before reporting the timeout. Never equate socket close with exit.
          fail(timeoutFailure);
        }, options.timeoutMs)
      : null;

    let reconnect: ReturnType<typeof setTimeout> | null = null;
    let reconnected = false;
    const onOpen = () => {
      if (closed || failure || startSent) return;
      try {
        this.assertExecutionAllowed?.(sandboxId);
        options?.beforeSend?.();
        if (identity) assertObservedOwner?.(identity);
      } catch (error) {
        fail(error instanceof Error ? error : new Error('Sandbox exec authority changed'));
        socket.close();
        return;
      }
      startSent = true;
      transport.startSent = true;
      try {
        socket.send(
          JSON.stringify({
            type: 'start',
            start: {
              command: scriptPath,
              environment: identity
                ? SANDBOX_GOAL_SUPERVISOR_ENV
                : { TERM: 'xterm-256color', LANG: 'C.UTF-8', ...options?.env },
              tty: false,
              stdin: !identity && options?.stdin === true,
              height: 24,
              width: 80,
            },
          }),
        );
      } catch (error) {
        fail(error instanceof Error ? error : new Error('Sandbox start send failed'));
        socket.close();
        return;
      }
      if (identity) {
        try {
          options?.onProcessStarted?.(identity);
        } catch (error) {
          fail(error instanceof Error ? error : new Error('Sandbox Goal start ownership changed'));
          void cancelRemote().catch(() => {});
          return;
        }
      }
      if (options?.stdin) {
        options.onStdinWriter?.((data) => {
          if (closed) return;
          if (identity) {
            try {
              const packet = sandboxGoalInput(identity, ++inputSequence, data);
              inputBytes += data.length;
              if (inputBytes > 8 * 1024 * 1024) throw new Error('Sandbox Goal input queue full');
              inputWrites = inputWrites.then(async () => {
                if (closed || failure) return;
                await this.writeFile(sandboxId, packet.path, packet.content);
                inputBytes -= data.length;
              });
              void inputWrites.catch((error) => fail(error));
            } catch (error) {
              fail(error instanceof Error ? error : new Error('Sandbox Goal input failed'));
            }
            return;
          }
          socket.send(JSON.stringify({ type: 'stdin', data: data.toString('base64') }));
        });
      }
    };
    const onMessage: NonNullable<WebSocketLike['onmessage']> = (event) => {
      try {
        const frame = JSON.parse(String(event.data)) as {
          type?: string;
          data?: string;
          exitCode?: number;
        };
        if (frame.type === 'stdout' || frame.type === 'stderr') {
          const text = Buffer.from(frame.data ?? '', 'base64').toString('utf-8');
          queue.push(frame.type === 'stdout' ? { stdout: text } : { stderr: text });
        } else if (frame.type === 'exit_code') {
          if (!isObservedExitCode(frame.exitCode)) {
            fail(new Error('Sandbox exec received an invalid exit code'));
            return;
          }
          exitReceived = true;
          queue.push({ exitCode: frame.exitCode });
          socket.close();
        } else if (frame.type === 'error') {
          // Provider frames are untrusted: never interpolate their payload into errors/logs.
          fail(transportError('reported an error'));
        }
      } catch {
        fail(transportError('received an invalid protocol frame'));
      }
      wake();
    };
    const onError = () => {
      if (!identity && !startSent && !reconnected && !failure && !closed) {
        // Retry only the connection, using the same staged wrapper and original
        // deadline. A throwing start send is ambiguous and never enters here.
        reconnected = true;
        reconnect = setTimeout(() => {
          reconnect = null;
          if (failure || closed) return;
          try {
            this.assertExecutionAllowed?.(sandboxId);
            options?.beforeSend?.();
            socket = connect();
            bindSocket(socket);
          } catch {
            transport.errorEvent = true;
            fail(transportError('WebSocket reconnect failed before start'));
          }
        }, 1_000);
        this.logger.warn(
          { transport: { ...transport, errorEvent: true } },
          'Sandbox exec WebSocket failed before start; trying one new connection',
        );
        socket.close();
        return;
      }
      transport.errorEvent = true;
      transportFailure ??= transportError('WebSocket failed');
      fail(transportFailure);
    };
    const onClose: NonNullable<WebSocketLike['onclose']> = (event) => {
      if (closed) return;
      if (
        typeof event.code === 'number' &&
        Number.isInteger(event.code) &&
        event.code >= 1000 &&
        event.code <= 4999
      )
        transport.closeCode = event.code;
      transport.closeReason = safeExecCloseReason(event.reason);
      transport.closeSource = localClose ? 'local' : 'remote';
      if (!exitReceived) {
        transportFailure ??= transportError('closed before reporting an exit code');
        // onerror commonly precedes onclose. Retain close details on the first error too.
        transportFailure.message = transportError('closed before reporting an exit code').message;
        fail(transportFailure);
        this.logger.warn(
          { transport: { ...transport } },
          'Sandbox exec stream closed without exit evidence',
        );
      }
      closed = true;
      wake();
    };

    const bindSocket = (candidate: WebSocketLike) => {
      // The retired connection may still deliver queued open/error/close events.
      const current = () => candidate === socket && reconnect === null;
      candidate.onopen = () => {
        if (current()) onOpen();
      };
      candidate.onmessage = (event) => {
        if (current()) onMessage(event);
      };
      candidate.onerror = () => {
        if (current()) onError();
      };
      candidate.onclose = (event) => {
        if (current()) onClose(event);
      };
    };
    bindSocket(socket);

    // Cancellation may be requested synchronously; initialize handlers first.
    options?.onCancelReady?.(cancelRemote);

    try {
      while (true) {
        const chunk = queue.shift();
        if (chunk) {
          if (timeoutFailure && chunk.exitCode !== undefined) {
            if (!assertObservedOwner) timedOutExitCode = chunk.exitCode;
            throw timeoutFailure;
          }
          if (identity && chunk.exitCode !== undefined) {
            let code: number | null;
            if (assertObservedOwner) {
              verifiedChildExit ??= await observeChild();
              assertObservedOwner(identity);
              code = verifiedChildExit;
            } else {
              code = sandboxGoalExit(
                identity,
                (await this.readFile(sandboxId, identity.pidPath)).toString('utf8'),
              );
            }
            if (code === null) {
              if (assertObservedOwner) throw unverifiedExecExit();
              throw new Error('Sandbox Goal termination is unconfirmed');
            }
            yield { exitCode: code };
            return;
          }
          yield chunk;
          if (chunk.exitCode !== undefined) {
            if (timeoutFailure) throw timeoutFailure;
            return;
          }
          continue;
        }
        if (failure) throw failure;
        if (closed) return;
        await new Promise<void>((resolve) => {
          notify = resolve;
        });
      }
    } catch (error) {
      // Before the send attempt, this adapter can prove the target never started.
      // Setting startSent before send deliberately keeps a throwing send ambiguous.
      if (!startSent) throw new ExecNotDispatchedError('before-start', error);
      if (timeoutFailure) {
        let cleanup: 'confirmed' | 'failed' = 'failed';
        try {
          await cancelRemote();
          cleanup = 'confirmed';
        } catch (err) {
          this.logger.warn({ err, sandboxId }, 'Failed to terminate timed-out sandbox exec');
        }
        // Keep bytes received during the termination grace period as well.
        // In strict mode only the current-owner child receipt is exit evidence.
        let observedExitCode = timedOutExitCode;
        for (const chunk of queue.splice(0)) {
          if (!assertObservedOwner && isObservedExitCode(chunk.exitCode))
            observedExitCode = chunk.exitCode;
          if (chunk.stdout || chunk.stderr) yield { stdout: chunk.stdout, stderr: chunk.stderr };
        }
        if (
          assertObservedOwner &&
          identity &&
          cleanup === 'confirmed' &&
          verifiedChildExit !== null
        ) {
          try {
            assertObservedOwner(identity);
            observedExitCode = verifiedChildExit;
          } catch {
            cleanup = 'failed';
          }
        }
        Object.assign(timeoutFailure, {
          execution: {
            cause: 'timeout',
            timeoutMs: options?.timeoutMs,
            cleanup,
            ...(observedExitCode !== undefined ? { observedExitCode } : {}),
          },
        });
        throw timeoutFailure;
      }
      if (!startSent || !identity || !failure || exitReceived) throw error;
      if (assertObservedOwner) {
        // Once send was attempted, a failed transport cannot prove dispatch or exit.
        // Prefer the exact observed result; otherwise only a receipt after stop settles.
        try {
          verifiedChildExit ??= await observeChild();
        } catch {
          assertObservedOwner(identity);
        }
        if (verifiedChildExit === null) await cancelRemote();
        assertObservedOwner(identity);
        if (verifiedChildExit !== null) {
          yield { exitCode: verifiedChildExit };
          return;
        }
        throw error;
      }
      if (transportFailure) {
        // This root-owned receipt names the exact exec ID. Read it before the
        // existing stop path: a lost delivery may follow an already observed exit.
        // Ordinary wrappers have only PID/start identity, never exit evidence.
        let observedExit: number | null = null;
        try {
          observedExit = sandboxGoalExit(
            identity,
            (await this.readFile(sandboxId, identity.pidPath)).toString('utf8'),
          );
        } catch {
          // Missing, malformed and rebound receipts cannot establish termination.
        }
        if (observedExit !== null) {
          yield { exitCode: observedExit };
          return;
        }
      }
      // Losing the RPC transport must stop this owned process. Only its private
      // supervisor receipt can turn transport uncertainty into an observed exit.
      try {
        const exitCode = await this.terminateRecordedExec(identity);
        yield { exitCode };
      } catch (terminationError) {
        if (transportFailure) throw transportFailure;
        throw terminationError;
      }
    } finally {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (reconnect) clearTimeout(reconnect);
      localClose = true;
      socket.close();
    }
  }

  /** Keep response bytes, auth and the entire independent observation inside a fixed budget. */
  private observeChildExit(
    identity: NativeGoalProcessIdentity,
    assertOwner: (identity: NativeGoalProcessIdentity) => void,
  ): Promise<number | null> {
    return withSandboxProofDeadline(5_000, (signal) =>
      this.readChildExit(identity, assertOwner, signal),
    );
  }

  private async readChildExit(
    identity: NativeGoalProcessIdentity,
    assertOwner: (identity: NativeGoalProcessIdentity) => void,
    signal: AbortSignal,
  ): Promise<number | null> {
    assertOwner(identity);
    sandboxGoalRoot(identity);
    const value = await this.requestData<unknown>(
      'GET',
      `${this.sandboxPath(identity.containerId)}/files`,
      { params: { path: identity.pidPath }, signal, boundedJsonBytes: 1024, singleAttempt: true },
    );
    signal.throwIfAborted();
    assertOwner(identity);
    return sandboxProcessExit(identity, value, true);
  }

  private stopObservedChild(
    identity: NativeGoalProcessIdentity,
    assertOwner: (identity: NativeGoalProcessIdentity) => void,
  ): Promise<number> {
    return withSandboxProofDeadline(10_000, async (signal) => {
      const root = sandboxGoalRoot(identity);
      const assertCurrent = () => {
        signal.throwIfAborted();
        assertOwner(identity);
      };
      assertCurrent();
      // Same private stop protocol as native Goals. Do not start a helper to turn
      // a never-started child into a successful (numeric zero) exit receipt.
      await this.writeFile(identity.containerId, `${root}/stop`, Buffer.from(identity.execId), {
        beforeSend: assertCurrent,
        timeoutMs: 5_000,
        singleAttempt: true,
      });
      for (let attempt = 0; attempt < 40; attempt++) {
        assertCurrent();
        const code = await this.readChildExit(identity, assertOwner, signal).catch(() => null);
        assertCurrent();
        if (code !== null) return code;
        await sleep(100);
      }
      throw unverifiedExecExit();
    });
  }

  async terminateRecordedExec(identity: NativeGoalProcessIdentity): Promise<number> {
    const root = sandboxGoalRoot(identity);
    await this.writeFile(identity.containerId, `${root}/stop`, Buffer.from(identity.execId));
    const readExit = async () => {
      try {
        return sandboxGoalExit(
          identity,
          (await this.readFile(identity.containerId, identity.pidPath)).toString('utf8'),
        );
      } catch (error) {
        // A missing pre-start receipt is expected; malformed or rebound receipts are not.
        if (
          error instanceof SyntaxError ||
          (error instanceof Error && error.message.includes('ownership changed'))
        )
          throw error;
        return null;
      }
    };
    for (let attempt = 0; attempt < 40; attempt++) {
      const code = await readExit();
      if (code !== null) return code;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    // Close the recorded-before-start crash window. The same root-owned lock and
    // stop marker prevent a late WebSocket start from ever launching the child.
    const cancelled = await this.exec(identity.containerId, [`${root}/supervisor.py`, '--cancel'], {
      user: 'root',
      timeoutMs: 5000,
    });
    if (cancelled.exitCode !== 0) throw new Error('Sandbox Goal termination is unconfirmed');
    const code = await readExit();
    if (code === null) throw new Error('Sandbox Goal termination is unconfirmed');
    return code;
  }

  /**
   * Stage `scriptBody` as an executable wrapper under `/tmp` and return its path.
   * The files API writes as `root:0644`, so the sandbox runtime cannot exec it
   * until we `chmod 0755` as root. Verify that step because a silent failure
   * resurfaces later as an opaque "permission denied" execve error. Shared by
   * `execStream` and `attachTerminal`, both of which need `command` to be a
   * single executable path.
   */
  private async stageExecutableWrapper(
    sandboxId: string,
    scriptBody: string,
    assertCurrent?: () => void,
  ): Promise<string> {
    const scriptPath = `/tmp/.autopod-execstream-${Date.now()}-${this.execStreamSeq++}.sh`;
    assertCurrent?.();
    await this.writeFile(sandboxId, scriptPath, Buffer.from(scriptBody, 'utf-8'), {
      beforeSend: assertCurrent,
    });
    assertCurrent?.();
    const chmod = await this.exec(sandboxId, ['chmod', '0755', scriptPath], {
      user: 'root',
      beforeSend: assertCurrent,
    });
    assertCurrent?.();
    if (chmod.exitCode !== 0) {
      throw new AutopodError(
        `Failed to stage sandbox exec-stream wrapper ${scriptPath}: chmod exited ${chmod.exitCode} ${chmod.stderr.trim()}`,
        'AZURE_SANDBOX_EXEC_STREAM',
        502,
      );
    }
    return scriptPath;
  }

  /**
   * Open an interactive TTY session over the exec-stream WebSocket (`tty:true`,
   * `stdin:true`). The shell one-liner is staged as an executable wrapper (the
   * `command` field is `execve`d literally — see `execStream`), then driven via
   * `stdin`/`resize` frames; the server merges stdout+stderr into TTY output.
   */
  async attachTerminal(
    sandboxId: string,
    options: SandboxTerminalOptions,
  ): Promise<SandboxTerminalSession> {
    const shellCommand = options.shellCommand ?? 'exec /bin/bash -l';
    const scriptPath = await this.stageExecutableWrapper(
      sandboxId,
      sandboxRuntimeUserScript(shellCommand),
      options.assertCurrent,
    );

    const token = await this.getAzureToken(DATA_SCOPE, 'data access token', 'AZURE_AUTH');
    const wsUrl = `${this.dataEndpoint.replace(/^https:/, 'wss:')}${this.sandboxPath(
      sandboxId,
    )}/exec/stream`;
    this.assertExecutionAllowed?.(sandboxId);
    options.assertCurrent?.();
    const socket = this.webSocketFactory(wsUrl, { Authorization: `Bearer ${token.token}` });

    const dataListeners: ((chunk: Buffer) => void)[] = [];
    const exitListeners: ((code: number) => void)[] = [];
    const errorListeners: ((err: Error) => void)[] = [];
    let exited = false;
    let closed = false;

    const emitExit = (code: number) => {
      if (exited) return;
      exited = true;
      for (const listener of exitListeners) listener(code);
    };
    const emitError = (err: Error) => {
      for (const listener of errorListeners) listener(err);
    };

    socket.onopen = () => {
      try {
        this.assertExecutionAllowed?.(sandboxId);
        options.assertCurrent?.();
      } catch (error) {
        closed = true;
        socket.close();
        emitError(error instanceof Error ? error : new Error(String(error)));
        return;
      }
      socket.send(
        JSON.stringify({
          type: 'start',
          start: {
            command: scriptPath,
            environment: { TERM: 'xterm-256color', LANG: 'C.UTF-8', ...options.env },
            tty: true,
            stdin: true,
            height: options.rows,
            width: options.cols,
          },
        }),
      );
    };
    socket.onmessage = (event) => {
      try {
        const frame = JSON.parse(String(event.data)) as {
          type?: string;
          data?: string;
          exitCode?: number;
        };
        if (frame.type === 'stdout' || frame.type === 'stderr') {
          const buf = Buffer.from(frame.data ?? '', 'base64');
          for (const listener of dataListeners) listener(buf);
        } else if (frame.type === 'exit_code') {
          emitExit(Number(frame.exitCode ?? 0));
          socket.close();
        } else if (frame.type === 'error') {
          emitError(
            new AutopodError(
              `Sandbox terminal on ${sandboxId} reported an error: ${String(event.data)}`,
              'AZURE_SANDBOX_EXEC_STREAM',
              502,
            ),
          );
        }
      } catch (err) {
        emitError(err instanceof Error ? err : new Error(String(err)));
      }
    };
    socket.onerror = () => {
      emitError(
        new AutopodError(
          `Sandbox terminal WebSocket failed for ${sandboxId}`,
          'AZURE_SANDBOX_EXEC_STREAM',
          502,
        ),
      );
    };
    socket.onclose = () => {
      closed = true;
      // A clean shell exit sends `exit_code` first; if the socket closes without
      // one, still surface a terminal exit so the route can close the client.
      emitExit(0);
    };

    return {
      onData: (listener) => dataListeners.push(listener),
      onExit: (listener) => exitListeners.push(listener),
      onError: (listener) => errorListeners.push(listener),
      write: (data) => {
        if (closed) return;
        try {
          this.assertExecutionAllowed?.(sandboxId);
        } catch {
          socket.close();
          return;
        }
        socket.send(JSON.stringify({ type: 'stdin', data: Buffer.from(data).toString('base64') }));
      },
      resize: (cols, rows) => {
        if (closed) return;
        socket.send(JSON.stringify({ type: 'resize', width: cols, height: rows }));
      },
      close: () => {
        if (closed) return;
        closed = true;
        socket.close();
      },
    };
  }

  async writeFile(
    sandboxId: string,
    path: string,
    content: Buffer,
    options?: SandboxFileWriteOptions,
  ): Promise<void> {
    await this.requestData('PUT', `${this.sandboxPath(sandboxId)}/files`, {
      body: content,
      headers: { 'Content-Type': 'application/octet-stream' },
      params: { path, createDirs: 'true' },
      okStatuses: [200, 201, 204],
      timeoutMs: options?.timeoutMs,
      singleAttempt: options?.singleAttempt,
      rejectRedirect: options?.rejectRedirect,
      beforeSend: () => {
        this.assertExecutionAllowed?.(sandboxId);
        options?.beforeSend?.();
      },
    });
  }

  async readFile(sandboxId: string, path: string, signal?: AbortSignal): Promise<Buffer> {
    try {
      const content = await this.requestDataBuffer('GET', `${this.sandboxPath(sandboxId)}/files`, {
        params: { path },
        signal,
        abortTokenAcquisition: true,
      });
      signal?.throwIfAborted();
      return content;
    } catch (error) {
      // Fetch body readers can report their own AbortError, even with a custom reason.
      signal?.throwIfAborted();
      throw error;
    }
  }

  async listFiles(sandboxId: string, path: string): Promise<SandboxDirListing> {
    const listing = await this.requestData<WireSandboxDirListing>(
      'GET',
      `${this.sandboxPath(sandboxId)}/files/list`,
      {
        params: { path },
      },
    );
    return {
      path: listing.path ?? path,
      entries: (listing.entries ?? []).map(normalizeSandboxFileInfo),
    };
  }

  async statFile(sandboxId: string, path: string): Promise<SandboxFileInfo> {
    const info = await this.requestData<WireSandboxFileInfo>(
      'GET',
      `${this.sandboxPath(sandboxId)}/files/stat`,
      {
        params: { path },
      },
    );
    return normalizeSandboxFileInfo(info);
  }

  async mkdir(sandboxId: string, path: string): Promise<void> {
    await this.requestData('POST', `${this.sandboxPath(sandboxId)}/files/mkdir`, {
      json: { path },
      okStatuses: [200, 201, 204, 409],
    });
  }

  async updateEgress(sandboxId: string, policy: SandboxEgressPolicy): Promise<void> {
    await this.requestData('POST', `${this.sandboxPath(sandboxId)}/egresspolicy`, {
      json: toWireEgressPolicy(policy),
      okStatuses: [200, 201, 204],
    });
    if (policy.trafficInspection === 'Full') {
      // SDK get_egress_policy reads the parent sandbox, not GET /egresspolicy.
      const observed = (await this.getSandbox(sandboxId)).egressPolicy;
      if (
        !observed ||
        observed.trafficInspection !== 'Full' ||
        observed.defaultAction !== policy.defaultAction ||
        (observed.rules?.length ?? 0) > 0 ||
        JSON.stringify(observed.hostRules ?? []) !== JSON.stringify(policy.hostRules)
      )
        throw new Error('managed-sandbox-egress-unconfirmed');
    }
  }

  async addPort(
    sandboxId: string,
    port: number,
    auth?: SandboxPortAuth,
    beforeSend?: () => void,
  ): Promise<SandboxExposedPort> {
    const body: { port: number; auth?: WirePortAuth } = { port };
    if (auth?.mode === 'anonymous') {
      body.auth = { anonymous: true };
    } else if (auth?.mode === 'entra') {
      if (
        !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(auth.tenantId) ||
        !auth.emails.length ||
        auth.emails.some((email) => !/^[^\s*@]+@[^\s*@]+\.[^\s*@]+$/.test(email))
      ) {
        throw new AutopodError(
          'Native app preview requires a trusted Entra tenant ID and an explicit email allowlist.',
          'PREVIEW_PORT_NOT_EXPOSED',
          409,
        );
      }
      const existing = (
        await this.getSandbox(sandboxId, { beforeSend }).catch(() => {
          throw new AutopodError(
            'Could not inspect sandbox ports. No exposure was requested.',
            'PREVIEW_PORT_NOT_EXPOSED',
            503,
          );
        })
      ).ports;
      if (existing?.some((p) => Number(p.port) === port))
        throw new AutopodError(
          'Sandbox port is already exposed. Inspect it before starting a new preview.',
          'PREVIEW_PORT_EXISTS',
          409,
        );
      body.auth = { entraId: { enabled: true, emails: auth.emails, tenantIds: [auth.tenantId] } };
    }
    let dispatched = false;
    let rejected = false;
    const response = await this.requestData<WireSandboxPort>(
      'POST',
      `${this.sandboxPath(sandboxId)}/ports/add`,
      {
        json: body,
        okStatuses: [200, 201, 202],
        singleAttempt: true,
        rejectRedirect: true,
        beforeSend: () => {
          beforeSend?.();
          dispatched = true;
        },
        onResponse: (res) => {
          rejected = [400, 401, 403, 404, 409, 422, 429].includes(res.status);
        },
      },
    ).catch((error) => {
      if (auth?.mode === 'entra' && (!dispatched || rejected))
        throw new AutopodError(
          'Native port request was not sent or was refused by Azure; check sandbox access and preview settings.',
          'PREVIEW_PORT_NOT_EXPOSED',
          409,
        );
      throw error; // lost response/5xx: do not replay, release the lease, or remove by port number
    });
    let resolved: WireSandboxPort = response;
    // The public URL is assigned asynchronously (confirmed live: the POST response
    // has no `url`; it appears on the sandbox's `ports[]` a few seconds later), so
    // poll the sandbox until the URL for this port materializes.
    if (!resolved.url) {
      for (let attempt = 0; attempt < PORT_URL_POLL_ATTEMPTS; attempt++) {
        await sleep(this.pollIntervalMs);
        const sandbox = await this.getSandbox(sandboxId).catch(() => null);
        const match = sandbox?.ports?.find((p) => Number(p.port) === port && p.url);
        if (match) {
          resolved = match;
          break;
        }
      }
    }
    return {
      port: Number(resolved.port ?? port),
      hostPort: resolved.hostPort,
      protocol: resolved.protocol,
      url: resolved.url,
    };
  }

  async removePort(sandboxId: string, port: number): Promise<void> {
    await this.requestData('POST', `${this.sandboxPath(sandboxId)}/ports/remove`, {
      json: { port },
      okStatuses: [200, 202, 204, 404],
    });
  }

  async suspend(sandboxId: string, _mode: 'memory' | 'disk' = 'memory'): Promise<void> {
    return this.trackRelease(sandboxId, () => this.suspendAndPoll(sandboxId));
  }

  private async suspendAndPoll(sandboxId: string): Promise<void> {
    const current = await this.getSandbox(sandboxId).catch(() => null);
    if (current && stoppedStates.has(current.state ?? '')) return;
    this.wakeupJournal?.assertReleasable(sandboxId);
    await this.requestData('POST', `${this.sandboxPath(sandboxId)}/stop`, {
      okStatuses: [200, 202, 204],
      beforeSend: () => {
        this.assertExecutionAllowed?.(sandboxId);
        this.assertStopAllowed?.(sandboxId);
        this.wakeupJournal?.assertReleasable(sandboxId);
      },
    });
    await this.pollState(
      () => this.getSandbox(sandboxId),
      (sandbox) => stoppedStates.has(sandbox.state ?? ''),
      `sandbox ${sandboxId} stop`,
    );
  }

  private readonly resumes = new Map<string, Promise<void>>();
  private readonly ownedResumes = new Map<string, number>();

  async resume(sandboxId: string, options: ContainerStartOptions = {}): Promise<void> {
    this.assertExecutionAllowed?.(sandboxId);
    // Ownership-specific callers must not inherit a different lifecycle's cancellation.
    // The durable claim, not this optimization, coalesces their actual mutations.
    if (options.assertCurrent) {
      this.ownedResumes.set(sandboxId, (this.ownedResumes.get(sandboxId) ?? 0) + 1);
      try {
        return await this.reconcileResume(sandboxId, options);
      } finally {
        const remaining = (this.ownedResumes.get(sandboxId) ?? 1) - 1;
        if (remaining) this.ownedResumes.set(sandboxId, remaining);
        else this.ownedResumes.delete(sandboxId);
      }
    }
    const existing = this.resumes.get(sandboxId);
    if (existing) return existing;
    const operation = this.reconcileResume(sandboxId, options);
    this.resumes.set(sandboxId, operation);
    try {
      await operation;
    } finally {
      if (this.resumes.get(sandboxId) === operation) this.resumes.delete(sandboxId);
    }
  }

  private async reconcileResume(sandboxId: string, options: ContainerStartOptions): Promise<void> {
    const controller = new AbortController();
    const timeoutMs = this.resumeTimeoutMs;
    const expiresAt = Date.now() + timeoutMs;
    let ownedIntent: string | undefined;
    const pendingError = (intentId: string) =>
      new AutopodError(
        `Sandbox wakeup requires reconciliation. Resume request ${intentId} for sandbox ${sandboxId} has not been confirmed Running. No additional resume was sent. Original resources are retained. Inspect wakeup evidence and the Azure request outcome before retrying; do not delete the sandbox.`,
        'SANDBOX_WAKEUP_RECONCILIATION_REQUIRED',
        409,
      );
    const timeoutError = () => {
      const pending = this.wakeupJournal?.pendingDispatchedIntent(this.wakeupKey(sandboxId));
      return pending
        ? pendingError(pending)
        : new AutopodError(
            'Retained sandbox was not observed Running in time.',
            'SANDBOX_WAKEUP_TIMEOUT',
            504,
          );
    };
    let rateLimitRejections = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(timeoutError());
      }, timeoutMs);
    });
    const check = () => {
      this.wakeupJournal?.recovery.assertWakeable(sandboxId);
      this.assertWakeAllowed?.(sandboxId);
      options.assertCurrent?.();
      // Synchronous SQLite/token work can delay timer delivery beyond the deadline.
      if (Date.now() >= expiresAt) {
        controller.abort();
        throw timeoutError();
      }
      controller.signal.throwIfAborted();
    };
    const requestOptions = {
      signal: controller.signal,
      singleAttempt: true,
      beforeObserve: check,
      timeoutMs: Math.min(timeoutMs, 15_000),
    };
    const reconcile = async () => {
      while (true) {
        check();
        const current = await this.getSandbox(sandboxId, requestOptions);
        check();
        if (current.state === 'Running') return;
        if (['Failed', 'Deleted', 'Deleting', 'Terminated'].includes(current.state ?? '')) {
          throw new AutopodError(
            'Retained sandbox cannot be woken from its terminal state.',
            'SANDBOX_WAKEUP_FAILED',
            502,
          );
        }
        if (stoppedStates.has(current.state ?? '')) {
          const journal = this.wakeupJournal;
          if (!journal)
            throw new AutopodError(
              'Durable wakeup journal unavailable; no resume was submitted.',
              'SANDBOX_WAKEUP_JOURNAL_UNAVAILABLE',
              503,
            );
          // Labels justify retaining a possible owner's source, never source adoption.
          const owner = current.labels?.podId ?? current.properties?.labels?.podId;
          const intent = journal.claim(
            this.wakeupKey(sandboxId),
            sandboxId,
            typeof owner === 'string' && owner.length <= 256 ? owner : undefined,
          );
          // A later caller cannot make progress by repeating a full polling budget.
          // The initiating caller may still observe its own request; others get the
          // exact retained identity immediately, after a fresh provider GET.
          if (!intent.acquired && intent.id !== ownedIntent) throw pendingError(intent.id);
          if (intent.acquired) {
            ownedIntent = intent.id;
            try {
              const response = await this.request(
                'data',
                'POST',
                `${this.dataEndpoint}${this.sandboxPath(sandboxId)}/resume`,
                {
                  ...requestOptions,
                  beforeSend: () => {
                    check();
                    journal.beginDispatch(intent.id);
                  },
                  timeoutMs: Math.max(
                    1,
                    Math.min(this.resumeRequestTimeoutMs, expiresAt - Date.now()),
                  ),
                  onResponse: (response) => {
                    check();
                    journal.recordEvidence(intent.id, {
                      kind: 'response',
                      status: response.status,
                      diagnostics: safeAzureResponseDiagnostics(response),
                    });
                  },
                  headers: { 'x-ms-client-request-id': intent.id },
                  params: { 'api-version': API_VERSION },
                  okStatuses: [200, 202, 204, 409, 429],
                },
              );
              check();
              if (response.status === 429) {
                // The recorded rejection settled atomically, unlike a lost response.
                if (++rateLimitRejections >= this.retryMaxAttempts)
                  throw new AutopodError(
                    'Azure rejected sandbox wakeup because of rate limiting. No resume is pending from this rejection; retry after the provider backoff.',
                    'SANDBOX_WAKEUP_RATE_LIMITED',
                    429,
                  );
                const waitMs = Math.min(
                  await retryAfterMs(response, rateLimitRejections, this.retryBaseDelayMs),
                  this.retryMaxDelayMs,
                );
                check();
                await sleep(Math.max(this.pollIntervalMs, waitMs));
                continue;
              }
              if (response.status === 409) {
                const body = (await readJsonOrEmpty(response)) as { title?: string };
                check();
                if (body.title !== 'ResourceLocked')
                  throw new AutopodError(
                    'Sandbox resume returned an unrelated conflict; its intent remains retained.',
                    'SANDBOX_WAKEUP_CONFLICT',
                    409,
                  );
                // Only this exact response proves rejection before execution.
                journal.rejectLocked(intent.id);
              }
            } catch (error) {
              // Store only bounded error classification, never raw bodies or credentials.
              const errorCode = error instanceof AutopodError ? error.code : 'TRANSPORT_ERROR';
              journal.recordEvidence(intent.id, { kind: 'transport-error', errorCode });
              check();
              if (
                error instanceof AutopodError &&
                error.statusCode < 500 &&
                error.code !== 'SANDBOX_WAKEUP_SUPERSEDED'
              )
                throw error;
              this.logger.warn(
                { sandboxId, intentId: intent.id, errorCode },
                'Resume response unavailable; observing provider state without another POST',
              );
            }
          }
        }
        // Transitional/unknown states are observed, never resumed blindly.
        await sleep(this.pollIntervalMs);
      }
    };
    try {
      await Promise.race([reconcile(), deadline]);
    } finally {
      if (timer) clearTimeout(timer);
      controller.abort();
      // A revoked unsent claim cannot later dispatch: beforeSend uses an atomic CAS.
      // Once transport was admitted, never release the claim merely on timeout.
      if (ownedIntent) this.wakeupJournal?.revokeUnsent(ownedIntent);
    }
  }

  async observeDisposalAbsence(sandboxId: string): Promise<boolean> {
    // Do not settle wakeup claims, write compute observations, or accept a
    // generic gateway/group 404 as proof that an exact sandbox was removed.
    const response = await this.request(
      'data',
      'GET',
      `${this.dataEndpoint}${this.sandboxPath(sandboxId)}`,
      { okStatuses: [200, 404], params: { 'api-version': API_VERSION } },
    );
    if (response.status !== 404) return false;
    return isExactSandboxNotFound(await readJsonOrEmpty(response));
  }

  async dispatchDisposalDelete(
    sandboxId: string,
    validate: () => Promise<void>,
    admit: () => void,
  ): Promise<void> {
    const url = withQuery(`${this.dataEndpoint}${this.sandboxPath(sandboxId)}`, {
      'api-version': API_VERSION,
    });
    const token = await this.getAzureToken(DATA_SCOPE, 'data access token', 'AZURE_AUTH');
    await validate();
    this.wakeupJournal?.recovery.checkReleaseScope(sandboxId, this.wakeupKey(sandboxId));
    this.assertReleaseAllowed?.(sandboxId);
    this.wakeupJournal?.assertReleasable(sandboxId);
    const headers = { Authorization: `Bearer ${token.token}` };
    const signal = AbortSignal.timeout(15_000);
    admit();
    const status = this.injectedFetch
      ? await this.injectedFetch(url, {
          method: 'DELETE',
          headers,
          signal,
          redirect: 'error',
        }).then((response) => {
          void response.body?.cancel().catch(() => {});
          return response.status;
        })
      : await new Promise<number | undefined>((resolve, reject) => {
          // A fresh native request has no redirects, response-based retry, or
          // Fetch's HTTP 421 replay. Receipt observation owns all uncertainty.
          const request = httpsRequest(
            url,
            { method: 'DELETE', headers, signal, agent: false },
            (response) => {
              resolve(response.statusCode);
              response.destroy();
            },
          );
          request.once('error', reject);
          request.end();
        });
    if (status === undefined || ![200, 202, 204, 404].includes(status))
      throw new AutopodError(
        'Azure DELETE outcome is unconfirmed.',
        'AZURE_DELETE_UNCONFIRMED',
        502,
      );
  }

  async observeRestartSandbox(id: string, podId: string, signal: AbortSignal) {
    const state = await this.observeDisposalSandbox(id, podId, signal);
    return state === 'deleting' ? 'unknown' : state;
  }

  async observeDisposalSandbox(id: string, podId: string, signal: AbortSignal) {
    const observed = await this.observeInventorySandbox(id, signal);
    if (observed.kind !== 'present') return observed.kind === 'absent' ? 'absent' : 'unknown';
    const { labels, state } = observed.resource;
    if (
      labels.managedBy !== 'autopod' ||
      labels.podId !== podId ||
      labels.savedHostRequest !== undefined ||
      labels.executionSpecDigest !== undefined
    )
      return 'unknown';
    if (state === 'Stopped' || state === 'Suspended') return 'stopped';
    if (state === 'Deleting') return 'deleting';
    return state === 'Running' ? 'running' : 'unknown';
  }

  async observeInventorySandbox(
    id: string,
    signal: AbortSignal,
  ): Promise<RuntimeInventoryExactObservation<SandboxDescriptor>> {
    // Bypass getSandbox, readStatus and all accounting and wake observations.
    const response = await this.request(
      'data',
      'GET',
      `${this.dataEndpoint}${this.sandboxPath(id)}`,
      {
        okStatuses: [200, 404],
        params: { 'api-version': API_VERSION },
        signal,
        singleAttempt: true,
        boundedJsonBytes: 64 * 1024,
      },
    );
    const body = await readBoundedExecJson(response, 64 * 1024);
    if (response.status === 404)
      return isExactSandboxNotFound(body)
        ? { kind: 'absent' }
        : { kind: 'unverified', reason: 'absence-unverified' };
    if (!body || typeof body !== 'object' || Array.isArray(body))
      return { kind: 'unverified', reason: 'invalid-identity' };
    const sandbox = body as SandboxResponse;
    assertConsistentRestartDescriptor(sandbox);
    if (sandbox.id !== id) return { kind: 'unverified', reason: 'invalid-identity' };
    const labels = sandbox.labels ?? sandbox.properties?.labels ?? {};
    const state = sandbox.state ?? sandbox.properties?.state;
    return { kind: 'present', resource: { id, labels, state } };
  }

  hasRestartMutation(podId: string, ids: string[]): boolean {
    return (
      this.creating.has(podId) ||
      ids.some(
        (id) => this.resumes.has(id) || this.ownedResumes.has(id) || this.disposalConflicts.has(id),
      )
    );
  }

  async getStatus(sandboxId: string): Promise<SandboxStatus> {
    return this.readStatus(sandboxId, true);
  }

  /** Accounting samples must never settle wakeup claims or grant lifecycle rights. */
  async sampleCompute(sandboxId: string): Promise<void> {
    await this.readStatus(sandboxId, false);
  }

  private async readStatus(sandboxId: string, lifecycle: boolean): Promise<SandboxStatus> {
    const response = await this.request(
      'data',
      'GET',
      `${this.dataEndpoint}${this.sandboxPath(sandboxId)}`,
      { okStatuses: [200, 404], params: { 'api-version': API_VERSION } },
    ).catch((error) => {
      this.recordCompute(
        sandboxId,
        isStatusError(error, 404) ? null : { id: sandboxId, state: 'Unknown' },
      );
      throw error;
    });
    // A 404 is a confirmed deletion, not an indeterminate data-plane failure.
    // Keep it distinct from an unavailable/unknown status so pod recovery does
    // not wait or park a sandbox that Azure has definitively removed.
    if (response.status === 404) {
      this.recordCompute(sandboxId, null);
      return 'deleted';
    }
    const sandbox = (await readJsonOrEmpty(response)) as SandboxResponse;
    this.recordCompute(sandboxId, sandbox);
    if (sandbox.state === 'Running') {
      if (lifecycle) this.wakeupJournal?.observeRunning(this.wakeupKey(sandboxId), sandboxId);
      return 'running';
    }
    if (stoppedStates.has(sandbox.state ?? '')) return 'stopped';
    return 'unknown';
  }

  private async ensureSandboxGroup(): Promise<void> {
    if (this.config.assumeGroupExists) return;
    this.groupReady ??= this.ensureSandboxGroupOnce();
    return this.groupReady;
  }

  private async ensureSandboxGroupOnce(): Promise<void> {
    const path = this.armGroupPath();
    const existing = await this.requestArm('GET', path, { okStatuses: [200, 404] });
    if (existing.status !== 404) return;

    this.logger.info(
      { sandboxGroup: this.config.sandboxGroup, location: this.config.location },
      'Creating Azure sandbox group',
    );
    const created = await this.requestArm('PUT', path, {
      json: {
        location: this.config.location,
        ...(this.config.imagePullIdentityResourceId
          ? { identity: userAssignedIdentity(this.config.imagePullIdentityResourceId) }
          : {}),
      },
      okStatuses: [200, 201, 202],
      raw: true,
    });
    await this.pollArmOperation(created.response, path);
  }

  private async requireReadyDiskImage(image: string, id: string): Promise<DiskImageResponse> {
    if (!/@sha256:[a-f0-9]{64}$/.test(image)) throw new Error('managed-image-digest-required');
    const key = await this.buildDiskImageKey(image);
    const disk = await this.getDiskImage(id, { singleAttempt: true, timeoutMs: 10_000 });
    const labels = diskImageLabels(disk);
    if (
      disk.id !== id ||
      !readyStates.has(diskImageState(disk)) ||
      disk.image?.base !== key.sourceReference ||
      labels.managedBy !== 'autopod' ||
      labels.sourceImageHash !== key.sourceImageHash ||
      labels.sourceDigest !== key.sourceDigest
    )
      throw new Error('sandbox-ready-disk-image-mismatch');
    return disk;
  }

  private async ensureDiskImage(baseImage: string): Promise<DiskImageResponse> {
    const key = await this.buildDiskImageKey(baseImage);
    const existingImages = await this.listDiskImages();
    const reusable = await this.findReusableDiskImage(key, existingImages);
    if (reusable) {
      await this.gcStaleDiskImages(key, existingImages);
      return reusable;
    }

    const created = await this.createDiskImage(key.sourceReference, key);
    await this.gcStaleDiskImages(key, existingImages);
    return created;
  }

  private async buildDiskImageKey(baseImage: string): Promise<DiskImageKey> {
    const sourceImageHash = stableHash(baseImage, 16);
    const digestFromReference = imageDigestFromReference(baseImage);
    const resolvedDigest =
      digestFromReference === undefined && this.resolveImageDigest
        ? await this.resolveImageDigest(baseImage)
        : undefined;
    const sourceDigest =
      digestFromReference ?? resolvedDigest ?? `tag:${stableHash(baseImage, 32)}`;
    if ((digestFromReference || resolvedDigest) && !/^sha256:[a-f0-9]{64}$/.test(sourceDigest)) {
      throw new AutopodError(
        `Could not resolve image digest for ${baseImage}`,
        'AZURE_SANDBOX_IMAGE_DIGEST',
        502,
      );
    }

    const digestHash = stableHash(sourceDigest, 12);
    const name = `autopod-${sourceImageHash}-${digestHash}`;
    return {
      sourceReference: sourceDigest.startsWith('sha256:')
        ? `${baseImage.replace(/@.*$/, '').replace(/:[^/]+$/, '')}@${sourceDigest}`
        : baseImage,
      name,
      sourceImageHash,
      sourceDigest,
      labels: {
        managedBy: 'autopod',
        name,
        sourceImageHash,
        sourceDigest,
      },
    };
  }

  private async findReusableDiskImage(
    key: DiskImageKey,
    images: DiskImageResponse[],
  ): Promise<DiskImageResponse | undefined> {
    for (const image of images) {
      const labels = diskImageLabels(image);
      if (
        labels.managedBy !== 'autopod' ||
        labels.sourceImageHash !== key.sourceImageHash ||
        labels.sourceDigest !== key.sourceDigest ||
        (key.sourceDigest.startsWith('sha256:') && image.image?.base !== key.sourceReference)
      ) {
        continue;
      }

      const id = image.id;
      if (!id) {
        this.logger.warn({ diskImage: image }, 'Skipping disk image without id');
        continue;
      }

      const state = diskImageState(image);
      if (readyStates.has(state)) {
        this.logger.info(
          { diskImageId: id, sourceImageHash: key.sourceImageHash, sourceDigest: key.sourceDigest },
          'Reusing Azure sandbox disk image',
        );
        return image;
      }
      if (state === 'Failed' || state === 'Deleting') {
        this.logger.warn({ diskImageId: id, state }, 'Discarding unusable disk image');
        await this.deleteDiskImage(id).catch((err) => {
          this.logger.warn({ err, diskImageId: id }, 'Failed to delete unusable disk image');
        });
        continue;
      }

      this.logger.info({ diskImageId: id, state }, 'Waiting for existing disk image');
      return this.pollState(
        () => this.getDiskImage(id),
        (diskImage) => readyStates.has(diskImageState(diskImage)),
        `disk image ${id}`,
        (diskImage) => diskImageState(diskImage) === 'Failed',
      );
    }
    return undefined;
  }

  private async gcStaleDiskImages(key: DiskImageKey, images: DiskImageResponse[]): Promise<void> {
    const staleIds = images
      .filter((image) => {
        const labels = diskImageLabels(image);
        return (
          labels.managedBy === 'autopod' &&
          labels.sourceImageHash === key.sourceImageHash &&
          labels.sourceDigest !== key.sourceDigest &&
          typeof image.id === 'string' &&
          image.id.length > 0
        );
      })
      .map((image) => image.id as string);

    for (const id of staleIds) {
      await this.deleteDiskImage(id).catch((err) => {
        this.logger.warn({ err, diskImageId: id }, 'Failed to delete stale disk image');
      });
    }
  }

  private async listDiskImages(): Promise<DiskImageResponse[]> {
    const response = await this.requestData<DiskImageListResponse | DiskImageResponse[]>(
      'GET',
      `${this.groupPath()}/diskimages`,
      { okStatuses: [200, 404] },
    );
    if (Array.isArray(response)) return response;
    return response.value ?? response.items ?? response.diskImages ?? [];
  }

  private async createDiskImage(baseImage: string, key: DiskImageKey): Promise<DiskImageResponse> {
    this.logger.info(
      { image: baseImage, sourceImageHash: key.sourceImageHash, sourceDigest: key.sourceDigest },
      'Creating Azure sandbox disk image',
    );
    const registryCredentials =
      this.config.registryCredentials ?? (await this.resolveAcrRegistryCredentials(baseImage));
    const initial = await this.requestData<DiskImageResponse>(
      'PUT',
      `${this.groupPath()}/diskimages`,
      {
        json: {
          image: { base: baseImage },
          ...(this.config.imagePullIdentityResourceId
            ? { managedIdentityResourceId: this.config.imagePullIdentityResourceId }
            : {}),
          ...(registryCredentials ? { registryCredentials } : {}),
          labels: key.labels,
        },
        timeoutMs: DISK_IMAGE_CREATE_REQUEST_TIMEOUT_MS,
      },
    );
    const id = requiredId(initial, 'disk image');
    this.logger.info({ diskImageId: id }, 'Azure sandbox disk image accepted');
    return this.pollState(
      () => this.getDiskImage(id),
      (image) => readyStates.has(diskImageState(image)),
      `disk image ${id}`,
      (image) => diskImageState(image) === 'Failed',
    );
  }

  private async resolveAcrRegistryCredentials(
    baseImage: string,
  ): Promise<SandboxRegistryCredentials | undefined> {
    const registry = registryHostFromImage(baseImage);
    if (!registry?.endsWith('.azurecr.io')) {
      return undefined;
    }

    this.logger.info({ registry }, 'Minting ACR refresh token for Azure sandbox image pull');
    const token = await this.getAzureToken(ACR_TOKEN_SCOPE, 'ACR access token', 'AZURE_ACR_AUTH');

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), ACR_EXCHANGE_TIMEOUT_MS);
    let response: Response;
    try {
      response = await this.fetchFn(`https://${registry}/oauth2/exchange`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'access_token',
          service: registry,
          access_token: token.token,
        }),
        signal: controller.signal,
      });
    } catch (err) {
      if (isAbortError(err)) {
        throw new AutopodError(
          `ACR token exchange timed out for ${registry} after ${ACR_EXCHANGE_TIMEOUT_MS}ms`,
          'AZURE_ACR_AUTH',
          504,
        );
      }
      throw err;
    } finally {
      clearTimeout(timeout);
    }
    if (!response.ok) {
      const body = await response.text();
      throw new AutopodError(
        `ACR token exchange failed for ${registry} (${response.status} ${response.statusText}): ${body.slice(
          0,
          300,
        )}`,
        'AZURE_ACR_AUTH',
        401,
      );
    }

    const body = (await response.json()) as { refresh_token?: unknown };
    if (typeof body.refresh_token !== 'string' || body.refresh_token.length === 0) {
      throw new AutopodError(
        `ACR token exchange for ${registry} did not return a refresh token`,
        'AZURE_ACR_AUTH',
        401,
      );
    }

    return { username: ACR_DOCKER_USERNAME, token: body.refresh_token };
  }

  private async createSandboxFromDiskImage(
    diskImageId: string,
    options: CreateSandboxOptions,
    custody?: RetainedSandboxCreate,
    label?: string,
  ): Promise<SandboxResponse> {
    this.logger.info({ diskImageId, tier: options.tier }, 'Creating Azure sandbox from disk image');
    const initial = await this.requestData<SandboxResponse>(
      'PUT',
      `${this.groupPath()}/sandboxes`,
      {
        json: {
          sourcesRef: { diskImage: { id: diskImageId } },
          resources: sandboxTierResources(options.tier),
          lifecycle: {
            autoSuspendPolicy: { enabled: true, interval: 900, mode: 'Memory' },
          },
          environment: options.env ?? {},
          egressPolicy: toWireEgressPolicy(options.egressPolicy),
          labels: {
            purpose: 'autopod-sandbox',
            managedBy: 'autopod',
            podId: options.podId,
            ...(label ? { savedHostRequest: label } : {}),
            ...(options.managedSpecDigest
              ? { executionSpecDigest: managedDigestLabel(options.managedSpecDigest) }
              : {}),
          },
        },
        singleAttempt:
          Boolean(custody || options.allocationObserver || options.managedSpecDigest) ||
          this.config.readyDiskImageId !== undefined,
        beforeSend: () => {
          this.assertCreateAllowed?.(options.podId);
          custody?.assertCurrent();
          options.allocationObserver?.beforeSend();
        },
        ...(custody || options.allocationObserver ? { rejectRedirect: true } : {}),
        timeoutMs: CREATE_REQUEST_TIMEOUT_MS,
      },
    );
    const id = requiredId(initial, 'sandbox');
    // Bind before the first provider poll. The binder rejects aliases to the
    // original/another owner, so those IDs do not receive even a status read.
    custody?.acceptCreated(id);
    options.allocationObserver?.accepted(id);
    const assertCandidate = custody ? () => custody.assertCandidate(id) : undefined;
    this.logger.info({ sandboxId: id, diskImageId }, 'Azure sandbox create accepted');
    return this.pollState(
      async () => {
        if (!custody) {
          const sandbox = await this.getSandbox(id);
          if (options.allocationObserver && sandbox.id !== id)
            throw new Error('Reviewer sandbox readiness returned a different identity');
          return sandbox;
        }
        const sandbox = await this.getSandbox(id, {
          beforeSend: assertCandidate,
          beforeObserve: assertCandidate,
          rejectRedirect: true,
        });
        const labels = sandbox.labels ?? sandbox.properties?.labels;
        if (
          sandbox.id !== id ||
          labels?.savedHostRequest !== label ||
          labels?.podId !== options.podId ||
          labels?.managedBy !== 'autopod'
        )
          throw new AutopodError(
            'Sandbox create identity could not be verified',
            'SAVED_HOST_CANDIDATE_UNVERIFIED',
            409,
          );
        return sandbox;
      },
      (sandbox) => sandbox.state === 'Running',
      `sandbox ${id}`,
      (sandbox) => sandbox.state === 'Failed' || sandbox.state === 'Deleting',
    );
  }

  private async getSandbox(
    sandboxId: string,
    options: RequestOptions = {},
  ): Promise<SandboxResponse> {
    const sandbox = await this.requestData<SandboxResponse>(
      'GET',
      this.sandboxPath(sandboxId),
      options,
    ).catch((error) => {
      this.recordCompute(
        sandboxId,
        isStatusError(error, 404) ? null : { id: sandboxId, state: 'Unknown' },
      );
      throw error;
    });
    options.signal?.throwIfAborted();
    options.beforeObserve?.();
    this.recordCompute(sandboxId, sandbox);
    if (sandbox.state === 'Running')
      this.wakeupJournal?.observeRunning(this.wakeupKey(sandboxId), sandboxId);
    return sandbox;
  }

  private recordCompute(id: string, sandbox: SandboxResponse | null): void {
    try {
      if (this.computeGaps.has(id)) this.observeCompute?.(id, { id, state: 'Unknown' });
      this.observeCompute?.(id, sandbox);
      this.computeGaps.delete(id);
    } catch (error) {
      this.computeGaps.add(id);
      this.logger.warn({ error, sandboxId: id }, 'Compute observation unavailable');
    }
  }

  getResourceKey(sandboxId: string): string {
    return this.wakeupKey(sandboxId);
  }

  private wakeupKey(sandboxId: string): string {
    return `${this.dataEndpoint}${this.sandboxPath(sandboxId)}`.toLowerCase();
  }

  private async getDiskImage(
    diskImageId: string,
    options: RequestOptions = {},
  ): Promise<DiskImageResponse> {
    return this.requestData<DiskImageResponse>(
      'GET',
      `${this.groupPath()}/diskimages/${seg(diskImageId)}`,
      options,
    );
  }

  private async deleteDiskImage(diskImageId: string): Promise<void> {
    await this.requestData('DELETE', `${this.groupPath()}/diskimages/${seg(diskImageId)}`, {
      okStatuses: [200, 202, 204, 404],
    });
    await this.pollDeleted(() => this.getDiskImage(diskImageId), `disk image ${diskImageId}`);
  }

  private groupPath(): string {
    return `/subscriptions/${seg(this.config.subscriptionId)}/resourceGroups/${seg(
      this.config.resourceGroup,
    )}/sandboxGroups/${seg(this.config.sandboxGroup)}`;
  }

  private sandboxPath(sandboxId: string): string {
    return `${this.groupPath()}/sandboxes/${seg(sandboxId)}`;
  }

  private armGroupPath(): string {
    return `/subscriptions/${seg(this.config.subscriptionId)}/resourceGroups/${seg(
      this.config.resourceGroup,
    )}/providers/Microsoft.App/sandboxGroups/${seg(this.config.sandboxGroup)}`;
  }

  private async requestArm(
    method: string,
    path: string,
    options: RequestOptions & { raw: true },
  ): Promise<{ status: number; response: Response; data: unknown }>;
  private async requestArm(
    method: string,
    path: string,
    options?: RequestOptions,
  ): Promise<{ status: number; data: unknown }>;
  private async requestArm(
    method: string,
    path: string,
    options: RequestOptions = {},
  ): Promise<{ status: number; response?: Response; data: unknown }> {
    const baseUrl = options.rawUrl ? path : `https://management.azure.com${path}`;
    const response = await this.request('arm', method, baseUrl, {
      ...options,
      params: { 'api-version': API_VERSION, ...options.params },
    });
    const data = await readJsonOrEmpty(response);
    return options.raw
      ? { status: response.status, response, data }
      : { status: response.status, data };
  }

  private async requestData<T>(
    method: string,
    path: string,
    options: RequestOptions = {},
  ): Promise<T> {
    const response = await this.request('data', method, `${this.dataEndpoint}${path}`, {
      ...options,
      params: { 'api-version': API_VERSION, ...options.params },
    });
    return (
      options.boundedJsonBytes === undefined
        ? readJsonOrEmpty(response)
        : readBoundedExecJson(response, options.boundedJsonBytes)
    ) as Promise<T>;
  }

  private async requestDataBuffer(
    method: string,
    path: string,
    options: RequestOptions = {},
  ): Promise<Buffer> {
    const response = await this.request('data', method, `${this.dataEndpoint}${path}`, {
      ...options,
      params: { 'api-version': API_VERSION, ...options.params },
    });
    return Buffer.from(await response.arrayBuffer());
  }

  private async request(
    plane: 'arm' | 'data',
    method: string,
    baseUrl: string,
    options: RequestOptions,
  ): Promise<Response> {
    const token = await this.getAzureToken(
      plane === 'arm' ? ARM_SCOPE : DATA_SCOPE,
      `${plane} access token`,
      'AZURE_AUTH',
      options.abortTokenAcquisition || options.boundedJsonBytes !== undefined
        ? options.signal
        : undefined,
    );

    options.signal?.throwIfAborted();
    const url = withQuery(baseUrl, options.params);
    const okStatuses = options.okStatuses ?? [200, 201, 202, 204];

    // Retry loop for the data-plane rate limiter. A 429 means the request was NOT
    // processed, so retrying any method is safe. We honor the platform's
    // `retryAfterSeconds` (clamped) so we back off exactly as long as it asks,
    // then give up after `retryMaxAttempts` rather than hanging forever.
    //
    // The preview data plane can return an empty 403 for a data-plane request
    // that it rejected before performing the operation. Retry it through the
    // same bounded budget as 429s so idempotent file writes do not fail a pod
    // after one transient rejection. Non-empty 403s and ARM 403s remain
    // deterministic failures.
    for (let attempt = 1; ; attempt++) {
      options.signal?.throwIfAborted();
      const headers = new Headers(options.headers);
      headers.set('Authorization', `Bearer ${token.token}`);
      if (options.json !== undefined) {
        headers.set('Content-Type', 'application/json');
      }

      const controller = options.timeoutMs ? new AbortController() : null;
      const timeout = controller ? setTimeout(() => controller.abort(), options.timeoutMs) : null;
      let response: Response;
      try {
        options.beforeSend?.();
        response = await this.fetchFn(url, {
          method,
          headers,
          body: options.json !== undefined ? JSON.stringify(options.json) : options.body,
          ...(options.boundedJsonBytes !== undefined || options.rejectRedirect
            ? { redirect: 'error' as const }
            : {}),
          signal:
            options.signal && controller
              ? AbortSignal.any([options.signal, controller.signal])
              : (options.signal ?? controller?.signal),
        });
      } catch (err) {
        if (controller && isAbortError(err)) {
          throw new AutopodError(
            `Azure Sandboxes ${method} ${url} timed out after ${options.timeoutMs}ms`,
            'AZURE_SANDBOX_TIMEOUT',
            504,
          );
        }
        throw err;
      } finally {
        if (timeout) clearTimeout(timeout);
      }

      options.onResponse?.(response);
      if (
        options.rejectRedirect &&
        (response.redirected || (response.status >= 300 && response.status < 400))
      ) {
        void response.body?.cancel().catch(() => {});
        throw new AutopodError(
          'Sandbox transport redirect refused',
          'AZURE_SANDBOX_REDIRECT_REFUSED',
          409,
        );
      }

      // Do not read or log an error body, inspect clones, follow redirects, or
      // back off/retry a bounded collection. Its caller owns reconciliation.
      if (options.boundedJsonBytes !== undefined) {
        if (!(options.okStatuses ?? [200]).includes(response.status) || response.redirected) {
          void response.body?.cancel().catch(() => {});
          throw new AutopodError(
            'Bounded sandbox exec response unavailable',
            'AZURE_SANDBOX_EXEC_INVALID_RESPONSE',
            502,
          );
        }
        return response;
      }

      if (response.status === 429 && !options.singleAttempt && attempt < this.retryMaxAttempts) {
        const waitMs = Math.min(
          await retryAfterMs(response, attempt, this.retryBaseDelayMs),
          this.retryMaxDelayMs,
        );
        this.logger.warn(
          { plane, method, url, attempt, maxAttempts: this.retryMaxAttempts, waitMs },
          'Azure Sandboxes data plane rate-limited (429) — backing off and retrying',
        );
        await waitForRequestRetry(waitMs, response, options.signal);
        continue;
      }

      if (
        plane === 'data' &&
        response.status === 403 &&
        !options.singleAttempt &&
        attempt < this.retryMaxAttempts &&
        (await response.clone().text()).trim() === ''
      ) {
        const waitMs = Math.min(
          await retryAfterMs(response, attempt, this.retryBaseDelayMs),
          this.retryMaxDelayMs,
        );
        this.logger.warn(
          {
            plane,
            method,
            url,
            attempt,
            waitMs,
            ...safeAzureResponseDiagnostics(response),
          },
          'Azure Sandboxes data plane returned an empty 403 — retrying through retry budget',
        );
        await waitForRequestRetry(waitMs, response, options.signal);
        continue;
      }

      if (
        plane === 'data' &&
        response.status === 403 &&
        (await response.clone().text()).trim() === ''
      ) {
        throw new SandboxInfrastructureError(
          response.status,
          safeAzureResponseDiagnostics(response),
        );
      }

      // File sync reads fan out to one data-plane GET per directory entry. Azure's
      // preview gateway can terminate one of those connections with 502/503/504;
      // retry only reads so a recovered request cannot duplicate a write or exec.
      if (
        plane === 'data' &&
        method === 'GET' &&
        [502, 503, 504].includes(response.status) &&
        !options.singleAttempt &&
        attempt < this.retryMaxAttempts
      ) {
        const waitMs = Math.min(
          await retryAfterMs(response, attempt, this.retryBaseDelayMs),
          this.retryMaxDelayMs,
        );
        this.logger.warn(
          {
            plane,
            method,
            url,
            status: response.status,
            attempt,
            maxAttempts: this.retryMaxAttempts,
            waitMs,
            ...safeAzureResponseDiagnostics(response),
          },
          'Azure Sandboxes data-plane GET gateway failure — backing off and retrying',
        );
        await waitForRequestRetry(waitMs, response, options.signal);
        continue;
      }

      if (!okStatuses.includes(response.status)) {
        await throwAzureHttpError(response, method, url);
      }
      return response;
    }
  }

  private async getAzureToken(
    scope: string,
    label: string,
    code: string,
    signal?: AbortSignal,
  ): Promise<AccessToken> {
    signal?.throwIfAborted();
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let cancel: (() => void) | undefined;
    const timedOut = new Promise<never>((_, reject) => {
      if (signal) {
        cancel = () => reject(signal.reason);
        signal.addEventListener('abort', cancel, { once: true });
      }
      timeout = setTimeout(() => {
        reject(
          new AutopodError(
            `Azure credential timed out while acquiring ${label} after ${AZURE_TOKEN_TIMEOUT_MS}ms`,
            code,
            504,
          ),
        );
      }, AZURE_TOKEN_TIMEOUT_MS);
    });

    try {
      const credential = signal
        ? this.credential.getToken(scope, { abortSignal: signal })
        : this.credential.getToken(scope);
      const token = await Promise.race([credential, timedOut]);
      if (!token) {
        throw new AutopodError(`Azure credential did not return ${label}`, code, 401);
      }
      return token;
    } finally {
      if (timeout) clearTimeout(timeout);
      if (cancel) signal?.removeEventListener('abort', cancel);
    }
  }

  private async pollArmOperation(response: Response, fallbackGetPath: string): Promise<void> {
    const operationUrl =
      response.headers.get('Azure-AsyncOperation') ?? response.headers.get('Location');
    if (operationUrl) {
      await this.pollState(
        () =>
          this.requestArm('GET', operationUrl, { rawUrl: true }).then(
            (r) => r.data as { status?: string },
          ),
        (operation) => operation.status === 'Succeeded' || operation.status === undefined,
        `ARM operation ${operationUrl}`,
        (operation) => operation.status === 'Failed' || operation.status === 'Canceled',
      );
    }
    await this.pollState(
      () => this.requestArm('GET', fallbackGetPath).then((r) => r.data),
      () => true,
      `sandbox group ${this.config.sandboxGroup}`,
    );
  }

  private async pollState<T>(
    getter: () => Promise<T>,
    done: (resource: T) => boolean,
    label: string,
    failed: (resource: T) => boolean = () => false,
  ): Promise<T> {
    const deadline = Date.now() + 15 * 60 * 1000;
    let last: T;
    while (true) {
      last = await getter();
      if (done(last)) return last;
      if (failed(last)) {
        throw new AutopodError(`${label} entered failed state`, 'AZURE_SANDBOX_FAILED', 502);
      }
      if (Date.now() > deadline) {
        throw new AutopodError(
          `${label} did not become ready in time`,
          'AZURE_SANDBOX_TIMEOUT',
          504,
        );
      }
      await sleep(this.pollIntervalMs);
    }
  }

  private async pollDeleted(getter: () => Promise<unknown>, label: string): Promise<void> {
    const deadline = Date.now() + 5 * 60 * 1000;
    while (Date.now() <= deadline) {
      try {
        await getter();
      } catch (err) {
        if (isStatusError(err, 404)) return;
        throw err;
      }
      await sleep(this.pollIntervalMs);
    }
    throw new AutopodError(`${label} was not deleted in time`, 'AZURE_SANDBOX_TIMEOUT', 504);
  }
}

interface RequestOptions {
  signal?: AbortSignal;
  abortTokenAcquisition?: boolean;
  /** Synchronous admission recheck after token acquisition, immediately before transport. */
  beforeSend?: () => void;
  beforeObserve?: () => void;
  /** Synchronous, bounded response evidence capture before status/body handling. */
  onResponse?: (response: Response) => void;
  singleAttempt?: boolean;
  params?: Record<string, string | undefined>;
  headers?: Record<string, string>;
  json?: unknown;
  body?: RequestInit['body'];
  okStatuses?: number[];
  timeoutMs?: number;
  raw?: boolean;
  rawUrl?: boolean;
  rejectRedirect?: boolean;
  boundedJsonBytes?: number;
}

function boundedExecResult(raw: unknown, limit: number): SandboxExecResult {
  const invalid = () =>
    new AutopodError('Bounded sandbox exec has no verified result', 'EXEC_EXIT_UNVERIFIED', 409);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw invalid();
  const { stdout, stderr, output, exitCode, exit_code } = raw as Record<string, unknown>;
  const code = exitCode ?? exit_code;
  if (
    !isObservedExitCode(code) ||
    (exitCode !== undefined && exit_code !== undefined && exitCode !== exit_code) ||
    (stdout !== undefined && output !== undefined && stdout !== output) ||
    [stdout, stderr, output].some((value) => value !== undefined && typeof value !== 'string')
  )
    throw invalid();
  const result = {
    stdout: (stdout ?? output ?? '') as string,
    stderr: (stderr ?? '') as string,
    exitCode: code,
  };
  if (Buffer.byteLength(result.stdout) + Buffer.byteLength(result.stderr) > limit) throw invalid();
  return result;
}

async function withSandboxProofDeadline<T>(
  timeoutMs: number,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      run(controller.signal),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(unverifiedExecExit());
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    controller.abort();
  }
}

async function readBoundedExecJson(response: Response, cap: number): Promise<unknown> {
  if (!response.body) throw new Error('bounded-exec-body-missing');
  const reader = response.body.getReader();
  try {
    let data = Buffer.allocUnsafe(Math.min(cap, 4096));
    let size = 0;
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      const next = size + chunk.value.byteLength;
      if (next > cap) throw new Error('bounded-exec-wire-limit');
      if (next > data.length) {
        const grown = Buffer.allocUnsafe(Math.min(cap, Math.max(next, 2 * data.length)));
        data.copy(grown, 0, 0, size);
        data = grown;
      }
      data.set(chunk.value, size);
      size = next;
    }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data.subarray(0, size)));
  } finally {
    // Cancellation must not delay the caller if the peer withholds the tail.
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

const readyStates = new Set(['Ready', 'Succeeded']);
const stoppedStates = new Set(['Stopped', 'Suspended', 'Idle']);

function endpointForRegion(location: string): string {
  return `https://management.${location.toLowerCase().replace(/\s+/g, '')}.azuredevcompute.io`;
}

function userAssignedIdentity(resourceId: string): {
  type: 'UserAssigned';
  userAssignedIdentities: Record<string, Record<string, never>>;
} {
  return {
    type: 'UserAssigned',
    userAssignedIdentities: { [resourceId]: {} },
  };
}

function toWireEgressPolicy(policy: SandboxEgressPolicy): {
  defaultAction: 'Allow' | 'Deny';
  hostRules?: Array<{ pattern: string; action: 'Allow' | 'Deny' }>;
  trafficInspection?: 'Full';
} {
  return {
    defaultAction: policy.defaultAction,
    ...(policy.trafficInspection ? { trafficInspection: policy.trafficInspection } : {}),
    ...(policy.hostRules.length > 0 ? { hostRules: policy.hostRules } : {}),
  };
}

function defaultWebSocketFactory(url: string, headers: Record<string, string>): WebSocketLike {
  const ctor = (
    globalThis as {
      WebSocket?: new (url: string, options?: { headers: Record<string, string> }) => WebSocketLike;
    }
  ).WebSocket;
  if (!ctor) {
    throw new AutopodError(
      'Global WebSocket is unavailable; Node 22+ is required for sandbox streaming exec',
      'AZURE_SANDBOX_EXEC_STREAM',
      500,
    );
  }
  // Node's undici WebSocket accepts a non-standard `headers` option in the
  // second argument — the same mechanism the reference SDK uses for auth.
  return new ctor(url, { headers });
}

/**
 * The exec-stream `start.command` is `execve`d literally as a single argv[0]
 * (not shell-interpreted, no arguments), so an arbitrary argv can only be run
 * by staging it as an executable wrapper script and exec-ing that path. This
 * builds that script: a `#!/bin/sh` shebang, a privilege guard for Azure
 * exec-stream sessions that start as root, an optional `cd` into `cwd`, then
 * `exec <argv>` so the command's exit code propagates as the script's own.
 */
export function streamExecScript(command: string[], cwd?: string): string {
  const argv = command.map(shellQuote).join(' ');
  const lines: string[] = [];
  if (cwd) lines.push(`cd ${shellQuote(cwd)} || exit 1`);
  lines.push(`exec ${argv}`);
  // su -c may create another session: keep descendants in the receipt's group.
  return sandboxRuntimeUserScript(
    lines.join('\n'),
    [
      'if [ "${AUTOPOD_STREAM_SESSION:-}" != "1" ]; then',
      '  exec env AUTOPOD_STREAM_SESSION=1 setsid -w "$0"',
      'fi',
      'umask 077',
      'stat=$(cat /proc/$$/stat) || exit 1',
      'rest=${stat##*) }; set -- $rest',
      'start=$(printf \'%s\' "${20}")',
      '(set -C; printf \'%s %s\\n\' "$$" "$start" > "$0.pid") || exit 1',
    ],
    true,
  );
}

/**
 * Azure's exec-stream frame has no user field and can start the wrapper as
 * root even though buffered validation execs run as the image user. Drop
 * root-started streams to the container's canonical user before they touch the
 * workspace, otherwise agent/test caches become root-owned and later
 * validation fails with EACCES. Non-root streams retain their existing user.
 */
function sandboxRuntimeUserScript(
  scriptBody: string,
  prelude: string[] = [],
  preserveProcessGroup = false,
): string {
  const identity = `HOME=${shellQuote(CONTAINER_HOME_DIR)} USER=${shellQuote(CONTAINER_USER)} LOGNAME=${shellQuote(CONTAINER_USER)}`;
  return [
    '#!/bin/sh',
    ...prelude,
    'if [ "$(id -u)" = "0" ]; then',
    `  exec env ${identity} su -m -s /bin/sh ${shellQuote(CONTAINER_USER)} ${preserveProcessGroup ? '--session-command' : '-c'} ${shellQuote(scriptBody)}`,
    'fi',
    scriptBody,
    '',
  ].join('\n');
}

export function processGroupProbeScript(): string {
  // A process can disappear after glob expansion/readability observation. Only
  // an absent proc directory settles that entry; unreadable existing entries
  // remain unknown. Unrelated process churn must not masquerade as owned work.
  // Read proc records with shell builtins, not one fork/exec per PID per poll.
  // Join all lines: Linux comm names can contain newlines. A truncated or
  // unreadable existing record remains unknown, never proof of termination.
  return [
    'read_proc_stat() { stat=; while IFS= read -r stat_line; do stat="${stat}${stat:+ }${stat_line}"; done < "$1"; [ -n "$stat" ]; }',
    'group_alive() { for stat_file in /proc/[0-9]*/stat; do',
    '[ -r "$stat_file" ] || { [ -d "${stat_file%/stat}" ] && return 0; continue; }',
    'read_proc_stat "$stat_file" 2>/dev/null || { [ -d "${stat_file%/stat}" ] && return 0; continue; }',
    'case "$stat" in *") "*) ;; *) [ -d "${stat_file%/stat}" ] && return 0; continue;; esac',
    'record_pid=${stat%% *}; proc_dir=${stat_file%/stat}',
    'case "$record_pid" in *[!0-9]*|"") [ -d "$proc_dir" ] && return 0; continue;; esac',
    '[ "$record_pid" = "${proc_dir##*/}" ] || { [ -d "$proc_dir" ] && return 0; continue; }',
    'rest=${stat##*) }; set -- $rest',
    '[ "$#" -ge 20 ] || { [ -d "$proc_dir" ] && return 0; continue; }',
    'case "$1" in R|S|D|Z|T|t|X|x|K|W|P|I) ;; *) [ -d "$proc_dir" ] && return 0; continue;; esac',
    'case "$3" in *[!0-9]*|"") [ -d "$proc_dir" ] && return 0; continue;; esac',
    'case "${20}" in *[!0-9]*|"") [ -d "$proc_dir" ] && return 0; continue;; esac',
    '[ "$3" = "$pid" ] && [ "$1" != "Z" ] && return 0',
    'done; return 1; }',
  ].join('\n');
}

/** Select receipt authority before signalling; worker receipts never authorize root kills. */
export function cancelStreamExecScript(pidPath: string): string {
  const terminate = terminatePidFileScript(pidPath);
  const { recordUnavailable, identityUnverified } = sandboxCleanupExit;
  return [
    `pid_file=${shellQuote(pidPath)}`,
    `[ -f "$pid_file" ] || { [ ! -L "$pid_file" ] || exit ${identityUnverified}; exit ${recordUnavailable}; }`,
    `[ ! -L "$pid_file" ] || exit ${identityUnverified}`,
    `receipt_authority=$(stat -c '%u:%a' "$pid_file") || exit ${recordUnavailable}`,
    'if [ "$receipt_authority" = 0:600 ]; then',
    terminate,
    'else',
    `worker_uid=$(id -u ${shellQuote(CONTAINER_USER)}) || exit ${identityUnverified}`,
    `[ "$worker_uid" -gt 0 ] && [ "$receipt_authority" = "$worker_uid:600" ] || exit ${identityUnverified}`,
    `exec su -m -s /bin/sh ${shellQuote(CONTAINER_USER)} --session-command ${shellQuote(terminate)}`,
    'fi',
  ].join('\n');
}

export function terminatePidFileScript(pidPath: string): string {
  const { recordUnavailable, identityUnverified, groupUnverified } = sandboxCleanupExit;
  return [
    `pid_file=${shellQuote(pidPath)}`,
    `[ -f "$pid_file" ] || { [ ! -L "$pid_file" ] || exit ${identityUnverified}; exit ${recordUnavailable}; }`,
    `[ ! -L "$pid_file" ] || exit ${identityUnverified}`,
    `[ -s "$pid_file" ] || exit ${recordUnavailable}`,
    // Elevated cleanup must never trust a receipt writable by the worker.
    `if [ "$(id -u)" = 0 ]; then [ "$(stat -c '%u:%a' "$pid_file")" = 0:600 ] || { echo 'Untrusted sandbox exec receipt' >&2; exit ${identityUnverified}; }; fi`,
    `read -r pid start < "$pid_file" || exit ${identityUnverified}`,
    `case "$start" in *[!0-9]*|"") exit ${identityUnverified};; esac`,
    `case "$pid" in *[!0-9]*|"") exit ${identityUnverified};; esac`,
    `[ "$pid" -gt 1 ] || exit ${identityUnverified}`,
    `[ -d /proc/1 ] || exit ${identityUnverified}`,
    processGroupProbeScript(),
    // A stale PID receipt must never signal an unrelated reused process group.
    `read_proc_stat /proc/"$pid"/stat || exit ${identityUnverified}`,
    'rest=${stat##*) }; set -- $rest',
    `[ "$3" = "$pid" ] && [ "\${20}" = "$start" ] || exit ${identityUnverified}`,
    'kill -TERM -"$pid" 2>/dev/null || true',
    'i=0',
    'while group_alive && [ "$i" -lt 20 ]; do sleep 0.1; i=$((i + 1)); done',
    'if group_alive; then kill -KILL -"$pid" 2>/dev/null || true; fi',
    'i=0',
    'while group_alive && [ "$i" -lt 20 ]; do sleep 0.1; i=$((i + 1)); done',
    `group_alive && exit ${groupUnverified}`,
    'rm -f "$pid_file"',
  ].join('; ');
}

function commandToShell(command: string[], env?: Record<string, string>): string {
  const envPrefix = env
    ? Object.entries(env)
        .map(([key, value]) => `${key}=${shellQuote(value)}`)
        .join(' ')
    : '';
  const commandText = command.map(shellQuote).join(' ');
  return envPrefix ? `env ${envPrefix} ${commandText}` : commandText;
}

function shellQuote(value: string): string {
  if (/^[A-Za-z0-9_/:=.,@%+-]+$/.test(value)) return value;
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function withQuery(baseUrl: string, params?: Record<string, string | undefined>): string {
  const url = new URL(baseUrl);
  for (const [key, value] of Object.entries(params ?? {})) {
    if (value !== undefined) url.searchParams.set(key, value);
  }
  return url.toString();
}

function seg(value: string): string {
  return encodeURIComponent(value);
}

function registryHostFromImage(image: string): string | undefined {
  const [firstComponent = ''] = image.split('/');
  if (!image.includes('/') || (!firstComponent.includes('.') && !firstComponent.includes(':'))) {
    return undefined;
  }
  return firstComponent.toLowerCase();
}

function imageDigestFromReference(image: string): string | undefined {
  const digestIndex = image.indexOf('@sha256:');
  if (digestIndex === -1) return undefined;
  return image.slice(digestIndex + 1);
}

function stableHash(value: string, length: number): string {
  return createHash('sha256').update(value).digest('hex').slice(0, length);
}

function diskImageLabels(image: DiskImageResponse): Record<string, string> {
  return image.labels ?? image.properties?.labels ?? {};
}

function diskImageState(image: DiskImageResponse): string {
  return image.status?.state ?? image.properties?.status?.state ?? '';
}

function normalizeSandboxFileInfo(info: WireSandboxFileInfo): SandboxFileInfo {
  const path = String(info.path ?? '');
  const name = String(info.name ?? path.split('/').filter(Boolean).at(-1) ?? '');
  return {
    name,
    path,
    isDirectory: Boolean(info.isDirectory ?? info.isDir ?? false),
    ...(typeof info.size === 'number' ? { size: info.size } : {}),
    ...(info.modifiedAt
      ? { modifiedAt: info.modifiedAt }
      : typeof info.modifiedTime === 'number'
        ? { modifiedAt: new Date(info.modifiedTime * 1000).toISOString() }
        : {}),
    ...(info.mode !== undefined ? { mode: String(info.mode) } : {}),
  };
}

function requiredId(resource: { id?: string }, label: string): string {
  if (!resource.id) {
    throw new AutopodError(
      `Azure ${label} response did not include an id`,
      'AZURE_BAD_RESPONSE',
      502,
    );
  }
  return resource.id;
}

async function readJsonOrEmpty(response: Response): Promise<unknown> {
  if (response.status === 204) return {};
  const text = await response.text();
  if (!text) return {};
  return JSON.parse(text) as unknown;
}

async function throwAzureHttpError(
  response: Response,
  method: string,
  url: string,
): Promise<never> {
  const content = await response.text().catch(() => '');
  const diagnostics = safeAzureResponseDiagnostics(response);
  const diagnosticText = Object.keys(diagnostics).length
    ? ` diagnostics=${JSON.stringify(diagnostics)}`
    : '';
  throw new AutopodError(
    `Azure Sandboxes ${method} ${url} failed with ${response.status}: ${content.slice(0, 1000)}${diagnosticText}`,
    'AZURE_SANDBOX_HTTP_ERROR',
    response.status,
  );
}

function safeAzureResponseDiagnostics(response: Response): Record<string, string> {
  const safeHeaders = [
    'x-ms-request-id',
    'x-ms-correlation-request-id',
    'request-id',
    'traceparent',
    'retry-after',
  ];
  const diagnostics: Record<string, string> = {};
  for (const name of safeHeaders) {
    const value = response.headers.get(name)?.trim();
    if (value) diagnostics[name] = value.slice(0, 256);
  }
  return diagnostics;
}

function bufferedExecFailure(err: unknown, dispatchAttempted: boolean): string {
  if (err instanceof SandboxInfrastructureError) return 'http';
  if (err instanceof AutopodError) {
    if (err.code === 'AZURE_SANDBOX_TIMEOUT') return 'timeout';
    if (err.code === 'AZURE_AUTH') return 'authentication';
    if (err.code === 'AZURE_SANDBOX_HTTP_ERROR') return 'http';
  }
  if (!dispatchAttempted) return 'pre_dispatch';
  if (err instanceof SyntaxError) return 'invalid_response';
  if (err instanceof TypeError) return 'network';
  return 'unknown';
}

/** Correlation IDs only, not arbitrary values from nominally safe header names. */
function safeBufferedExecHeaders(response: Response): Record<string, string> {
  const diagnostics: Record<string, string> = {};
  for (const name of [
    'x-ms-request-id',
    'x-ms-correlation-request-id',
    'request-id',
    'traceparent',
  ]) {
    const value = response.headers.get(name)?.trim();
    if (
      value &&
      (/^(?:[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}|[a-f0-9]{2}-[a-f0-9]{32}-[a-f0-9]{16}-[a-f0-9]{2})$/i.test(
        value,
      ) ||
        // The preview data plane can return a compact hex request ID on a 403.
        (name === 'x-ms-request-id' && /^[a-f0-9]{32}$/i.test(value)))
    ) {
      diagnostics[name] = value;
    }
  }
  return diagnostics;
}

function isStatusError(err: unknown, status: number): boolean {
  return err instanceof AutopodError && err.statusCode === status;
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === 'AbortError';
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function waitForRequestRetry(ms: number, response: Response, signal?: AbortSignal): Promise<void> {
  if (!signal) return sleep(ms);
  // A retry can use headers alone. Release any discarded response body.
  if (!response.bodyUsed) void response.body?.cancel().catch(() => {});
  return abortableSleep(ms, undefined, { signal });
}

/**
 * How long to wait before retrying a transient response. Prefer the platform's own
 * `Retry-After` header (seconds or HTTP-date) or body's `retryAfterSeconds`, then
 * fall back to exponential backoff. The caller clamps the result to a cap.
 */
async function retryAfterMs(response: Response, attempt: number, baseMs: number): Promise<number> {
  const header = response.headers.get('retry-after');
  if (header) {
    const secs = Number(header);
    if (Number.isFinite(secs)) return Math.max(0, secs * 1000);
    const when = Date.parse(header);
    if (!Number.isNaN(when)) return Math.max(0, when - Date.now());
  }
  // Body carries `{"retryAfterSeconds": N}`; reading it is safe here — a 429 response
  // is always discarded (we retry, never return it).
  try {
    const text = await response.text();
    if (text) {
      const parsed = JSON.parse(text) as { retryAfterSeconds?: unknown };
      if (typeof parsed.retryAfterSeconds === 'number') {
        return Math.max(0, parsed.retryAfterSeconds * 1000);
      }
    }
  } catch {
    // Fall through to backoff.
  }
  return baseMs * 2 ** (attempt - 1);
}

// Full 256-bit digest, losslessly encoded in 45 label-safe characters. The fixed
// alphanumeric ends also handle base64url values beginning/ending in '-' or '_'.
export function managedDigestLabel(digest: string): string {
  if (!/^sha256:[a-f0-9]{64}$/.test(digest)) throw new Error('invalid-managed-spec-digest');
  return `s${Buffer.from(digest.slice(7), 'hex').toString('base64url')}s`;
}
