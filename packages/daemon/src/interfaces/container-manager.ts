import type { Readable, Writable } from 'node:stream';
import type { ArtifactOutput, NativeGoalProcessIdentity } from '@autopod/shared';
import type { AllocationScope } from '../pods/retained-allocation-inventory.js';
import type { RecoveryFileContent, RecoveryFileListing } from './recovery-files.js';

export type SandboxFactsArtifactProof =
  | { kind: 'present'; hash: string }
  | { kind: 'missing' }
  | { kind: 'unavailable' };

export type SandboxFactsArtifactObserver = (
  path: string,
  assertCurrent: () => void,
) => Promise<SandboxFactsArtifactProof>;

/** Fence retained-resource wakeup across asynchronous provider/auth observations. */
export interface ContainerStartOptions {
  assertCurrent?: () => void;
}

/** Guard publication of a collected directory after asynchronous extraction. */
export interface DirectoryExtractionOptions {
  /** Private full-workspace archives may retain the source root mode; ordinary host sync keeps its root permissions. */
  preserveRootMode?: boolean;
  /** Called after verified wakeup, before export; permits separate wake/copy budgets. */
  onExportStarted?: () => void;
  /** Daemon-selected diagnostic phase; never remote command output or workspace paths. */
  onExportStep?: (
    step: 'archive creation' | 'part listing' | 'download and unpack' | 'host mirror',
  ) => void;
  signal?: AbortSignal;
  /** Synchronous ownership check immediately before collection and publication; throws if stale. */
  assertCurrent?: () => void;
}

/** Bound to one permanently held checks-only create intent. */
export interface RetainedSandboxCreate {
  requestHash: string;
  assertCurrent(): void;
  /** Durably bind the positive provider ID before any polling or upload. */
  acceptCreated(containerId: string): void;
  assertCandidate(containerId: string): void;
}

export interface ContainerSpawnConfig {
  allocation?: AllocationScope;
  image: string;
  managedSpecDigest?: string;
  podId: string;
  /** Host-owned provider namespace for retained replacements; logical identity stays podId. */
  resourceIdentity?: string;
  env: Record<string, string>;
  /** Initial working directory for the container process. Defaults to /workspace. */
  workingDir?: string;
  ports?: { container: number; host: number }[];
  volumes?: { host: string; container: string; readOnly?: boolean }[];
  /** Docker network name for network isolation */
  networkName?: string;
  /** Firewall script to execute after container start (iptables rules) */
  firewallScript?: string;
  /**
   * Grants the container's setup process CAP_SETPCAP so a subsequent trusted
   * exec can irreversibly clear its capability bounding set before inference.
   */
  enableCapabilityDrop?: boolean;
  /**
   * Network policy mode — controls fail-closed behaviour on firewall errors.
   * For `deny-all` and `restricted` pods, spawn aborts by default if the
   * firewall script fails (the container is force-removed). `allow-all` pods
   * always degrade gracefully. Set `AUTOPOD_FAIL_OPEN_FIREWALL=1` to opt out
   * of fail-closed and allow degraded spawn for isolated pods.
   */
  networkPolicyMode?: 'allow-all' | 'deny-all' | 'restricted';
  /**
   * Allowlisted egress hosts for `restricted` mode. The Docker backend encodes
   * these in `firewallScript` (iptables/HAProxy); the Sandboxes backend consumes
   * them directly to build its native per-sandbox egress policy.
   */
  allowedHosts?: string[];
  /** Hard memory limit in bytes. Omit for no limit. */
  memoryBytes?: number;
  /**
   * Hard CPU limit in NanoCpus (billionths of a core, Docker's `HostConfig.NanoCpus`
   * unit). E.g. `2 * 1e9` caps the container at 2 cores. Omit for no limit.
   */
  nanoCpus?: number;
  /** Optional provisioning progress callback for backends with multi-stage startup. */
  onProgress?: (message: string) => void;
  /**
   * Called immediately after the backend allocates the container identity.
   * System-owned callers use this to durably record the resource before startup continues.
   */
  onCreated?: (containerId: string) => void;
  /** Isolated reviewer only: positive, creation-time Docker engine and exact labeled ID. */
  onReviewerDockerBinding?: (engineId: string, containerId: string) => void;
  /** Opt-in, fenced at the single sandbox create request (not image/group preparation). */
  beforeSandboxCreate?: () => void;
  /** Whether Docker should expose host.docker.internal inside the container. Defaults to true. */
  exposeHostGateway?: boolean;
}

export interface ExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export interface FileWriteOptions {
  /** Ownership fence rechecked by the backend immediately before dispatch. */
  assertCurrent?: () => void;
  /** Never retry this mutation; lost responses remain owned by the caller's durable operation. */
  singleAttempt?: boolean;
  /** Parent directories already exist; do not rewrite their ownership/permissions. */
  preserveParentModes?: boolean;
  /** Bound remote file publication so control-plane refreshers can recover. */
  timeoutMs?: number;
  /**
   * Land the file owned by the container user (1000:1000) with exactly this mode, or throw.
   * Backends apply it natively: Docker pods drop every capability, so root inside them cannot
   * chown or chmod the container user's files after the fact.
   */
  mode?: number;
}

export interface ExecOptions {
  /** Captured authority, rechecked immediately before each backend dispatch/start. */
  assertCurrent?: () => void;
  cwd?: string;
  timeout?: number;
  /** Bound buffered stdout + stderr; exceeding it is uncertain execution, never verified termination. */
  maxOutputBytes?: number;
  /** Return only a positively observed stopped process and valid exit code, never a synthetic failure. */
  requireObservedExit?: boolean;
  /** One buffered provider request; a missing response must not be replayed. */
  fenceBufferedReplay?: boolean;
  /** Use a dedicated process session and bounded cleanup for local Docker validation tests. */
  superviseDockerTest?: boolean;
  /** Run the command as this user inside the container (e.g. 'root'). */
  user?: string;
  /**
   * Extra env vars to set on the exec'd process (in addition to the container's
   * main-process env). Used to inject per-call secrets like the NuGet credential
   * provider's VSS_NUGET_EXTERNAL_FEED_ENDPOINTS without baking them into the
   * container's creation env (which would expose them via `docker inspect`).
   */
  env?: Record<string, string>;
  /** Attach writable stdin for long-lived RPC subprocesses. Default false. */
  stdin?: boolean;
  /** Persist a backend identity before start. Unsupported adapters must refuse this option. */
  onProcessCreated?: (identity: NativeGoalProcessIdentity) => void;
  onProcessStarted?: (identity: NativeGoalProcessIdentity) => void;
  /** Ordinary Sandbox Codex: verify the bound owner before and after independent child-exit proof. */
  assertObservedProcessOwner?: (identity: NativeGoalProcessIdentity) => void;
  /** Opt in to best-effort local Docker memory observations while this invocation owns the resource. */
  isDockerWorkerObservationCurrent?: () => boolean;
}

export interface DockerWorkerExitEvidence {
  oomKillDelta: number;
  allocatedMemoryBytes?: number;
  lifetimePeakBytes?: number;
}

export interface StreamingExecResult {
  stdout: Readable;
  stderr: Readable;
  stdin?: Writable;
  /** Resolves only for an observed process exit; missing/transport evidence rejects. */
  exitCode: Promise<number>;
  /** Sample only after the runtime rules out completion and intentional stop. */
  observeUnexpectedExit?: () => Promise<DockerWorkerExitEvidence | undefined>;
  /** Resolves only after verified termination; closing a transport is insufficient. */
  kill(): Promise<void>;
}

export interface TerminalSessionOptions {
  /** Captured task/resource authority; rechecked before wake and shell dispatch. */
  assertCurrent?: () => void;
  /** Initial terminal width in columns. */
  cols: number;
  /** Initial terminal height in rows. */
  rows: number;
}

/**
 * An interactive TTY session attached to a running container — the backend for
 * the `WS /pods/:podId/terminal` route (`ap shell` / `ap attach`). TTY output
 * merges stdout and stderr into a single stream, mirroring a real terminal.
 */
export interface TerminalSession {
  /** Subscribe to merged TTY output bytes. */
  onData(listener: (chunk: Buffer) => void): void;
  /** Fired once when the remote shell exits, with its exit code. */
  onExit(listener: (exitCode: number) => void): void;
  /** Fired on a transport-level error. */
  onError(listener: (err: Error) => void): void;
  /** Write raw stdin bytes to the shell. */
  write(data: Buffer): void;
  /** Resize the TTY. Values are clamped by the caller. */
  resize(cols: number, rows: number): void;
  /** Close the session and release the transport. Idempotent. */
  close(): void;
}

export interface ContainerExecutionMetadata {
  /** Exact provider-returned ID, not a lookup name. */
  containerId?: string;
  /** Original artifact recovery requires private container-layer workspace storage. */
  workspaceStorage?: 'container' | 'mounted' | 'unknown';
  /** Immutable Docker creation labels; absence is not proof of retained execution ownership. */
  podId?: string;
  resourceIdentity?: string;
  imageDigest: string | null;
  memoryLimitBytes: number | null;
  cpuLimit: number | null;
  networkMode: string | null;
}

export interface ContainerManager {
  /** Credential-free exact provider namespace; required for durable sandbox recovery. */
  readonly executionResourceScope?: string;
  readonly readyDiskImageId?: string;
  /** Calls beforeSandboxCreate immediately before a single send, onCreated before readiness. */
  readonly supportsSandboxCreateBoundary?: boolean;
  /** Available only when an exec can be recorded before start and inspected after daemon restart. */
  readonly supportsExecRecovery?: boolean;
  /** Exact backend/engine/region/group/resource namespace, never an owner label. */
  getResourceKey?(containerId: string): Promise<string>;
  /**
   * Retained-finalization-only exact observation. Returns `deleted` only when the
   * same engine/provider authoritatively reports the exact resource absent; every
   * other failure throws. Never wakes, stops or changes the resource.
   */
  observeFinalizationResource?(
    containerId: string,
  ): Promise<{ resourceKey: string; status: 'running' | 'stopped' | 'deleted' }>;
  /** Bounded descriptor-relative read-only browser. NEVER resumes or changes a resource. */
  listRecoveryFiles?(
    containerId: string,
    options: ContainerStartOptions,
  ): Promise<RecoveryFileListing>;
  readRecoveryFile?(
    containerId: string,
    path: string,
    version: string,
    options: ContainerStartOptions,
  ): Promise<RecoveryFileContent>;
  /** Verifies backend identity and observed exit; never treats a lost transport or PID file as exit. */
  terminateRecordedExec?(identity: NativeGoalProcessIdentity): Promise<number>;
  /** Read actual backend identity; unsupported metadata remains unavailable. */
  getExecutionMetadata?(containerId: string): Promise<ContainerExecutionMetadata>;
  ensureManagedContainer?(config: ContainerSpawnConfig): Promise<string>;
  /** Read-only exhaustive observation for an ordinary pod, including unbound allocations. */
  isPodExecutionStopped?(podId: string, containerId: string | null): Promise<boolean>;
  /** Complete Azure group inventory; errors and partial lists must not prove absence. */
  listSandboxDisposalInventory?(): Promise<Array<{ id: string; labels: Record<string, string> }>>;
  observeSandboxDisposalAbsence?(sandboxId: string): Promise<boolean>;
  /** One read of the exact Azure sandbox, without listing, wakeup or accounting side effects. */
  observeExactSandbox?(
    sandboxId: string,
    signal: AbortSignal,
  ): Promise<{ kind: 'absent' | 'present' | 'unverified' }>;
  observeSandboxDisposalSet?(
    podId: string,
    ids: string[],
    signal: AbortSignal,
  ): Promise<{
    inventory: Array<{
      id: string;
      owner: string | null;
      managedBy: string | null;
      state: string | null;
    }>;
    exact: Array<{ id: string; state: 'running' | 'stopped' | 'absent' | 'deleting' | 'unknown' }>;
  } | null>;
  dispatchSandboxDisposalDelete?(
    sandboxId: string,
    validate: () => Promise<void>,
    admit: () => void,
  ): Promise<void>;
  /**
   * Stream the Docker-style tar archive of `containerPath` to `hostFile` (#644 prepared
   * dependency snapshots). Rejects, leaving a partial file for the caller to remove, when
   * the archive exceeds `maxBytes` or `timeoutMs`. Unsupported targets omit it.
   */
  exportPathArchive?(
    containerId: string,
    containerPath: string,
    hostFile: string,
    options: { maxBytes: number; timeoutMs: number },
  ): Promise<{ bytes: number; sha256: string }>;
  /** Extract a tar archive produced by `exportPathArchive` into `containerDir`. */
  importPathArchive?(
    containerId: string,
    hostFile: string,
    containerDir: string,
    options: { timeoutMs: number },
  ): Promise<void>;
  /** Strict managed /output extraction; unavailable implementations fail preflight. */
  extractManagedOutput?(
    containerId: string,
    staging: string,
    output: ArtifactOutput,
  ): Promise<void>;
  /**
   * Whether `execStreaming()` supports long-lived stdout/stderr streams for agent runtimes.
   * Omitted means supported for legacy/test managers; buffered-only managers must set false.
   */
  supportsStreamingExec?: boolean;
  spawn(config: ContainerSpawnConfig): Promise<string>; // returns containerId
  spawnRetainedSandbox?(
    config: ContainerSpawnConfig,
    custody: RetainedSandboxCreate,
  ): Promise<string>;
  kill(containerId: string): Promise<void>;
  /** Re-apply firewall rules to a running container (live policy update). Idempotent — flushes and re-applies. */
  refreshFirewall(containerId: string, script: string): Promise<void>;
  /** Stop a container without removing it. Idempotent — swallows "already stopped". */
  stop(containerId: string): Promise<void>;
  /** Start a previously stopped container. Idempotent — swallows "already running". */
  start(containerId: string, options?: ContainerStartOptions): Promise<void>;
  writeFile(
    containerId: string,
    path: string,
    content: string | Buffer,
    options?: FileWriteOptions,
  ): Promise<void>;
  /**
   * Publish one authenticated managed-worker control message without opening a
   * second exec session. Sandboxes use their daemon-authenticated files data
   * plane because Azure rejects concurrent buffered exec beside agent streaming.
   */
  writeManagedControl?(
    containerId: string,
    stateRoot: string,
    key: string,
    content: string,
  ): Promise<void>;
  readFile(containerId: string, path: string): Promise<string>;
  /** Read raw bytes from a container path. Same semantics as `readFile` but
   *  returns the file as a Buffer — required for binary files (PNG, PDF, etc.)
   *  that would be corrupted by utf-8 decoding. */
  readFileBinary(containerId: string, path: string): Promise<Buffer>;
  /**
   * Extract a directory from a container (works on stopped containers) to a host path.
   * Collects into staging before mirroring the host directory (preserving `excludes`).
   * Guarded extraction stages outside the host directory and checks ownership before publication.
   * Bare `excludes` entries such as `node_modules` match any path segment; entries
   * with slashes match that relative path and its descendants.
   */
  extractDirectoryFromContainer(
    containerId: string,
    containerPath: string,
    hostPath: string,
    excludes?: string[],
    options?: DirectoryExtractionOptions,
  ): Promise<void>;
  getStatus(
    containerId: string,
    mode?: 'managed-exit',
  ): Promise<'running' | 'stopped' | 'deleted' | 'unknown'>;
  execInContainer(
    containerId: string,
    command: string[],
    options?: ExecOptions,
  ): Promise<ExecResult>;
  /** Resolve the supervised Facts artifact probe for this exact Sandbox, not a buffered fallback. */
  getSandboxFactsArtifactObserver?(containerId: string): SandboxFactsArtifactObserver | undefined;
  /** Long commands supervised once and observed through bounded requests, when supported. */
  execObserved?(containerId: string, command: string[], options: ExecOptions): Promise<ExecResult>;
  /** One fenced mutation with observed exit; no redirect, replay, or cleanup on uncertainty. */
  execRetainedSandbox?(
    containerId: string,
    command: string[],
    options: { assertCurrent(): void; cwd?: string },
  ): Promise<ExecResult>;
  execStreaming(
    containerId: string,
    command: string[],
    options?: ExecOptions,
  ): Promise<StreamingExecResult>;
  /**
   * Attach an interactive TTY session for the terminal route. Optional — a
   * manager without interactive support omits it, and the terminal route rejects
   * the connection. Docker uses a hijacked TTY exec inline in the route; the
   * Sandboxes backend implements this over the exec-stream WebSocket TTY variant.
   */
  attachTerminal?(containerId: string, options: TerminalSessionOptions): Promise<TerminalSession>;
  /**
   * Expose an in-container port on a publicly-reachable URL. Optional — only the
   * Sandboxes backend supports it (Docker pods use daemon-local host ports). The
   * returned `url` may be undefined if the backend assigns it asynchronously and
   * it did not materialize in time.
   */
  exposePort?(containerId: string, port: number, options?: ExposePortOptions): Promise<ExposedPort>;
  /** Remove a previously exposed port. Idempotent. Optional (see `exposePort`). */
  unexposePort?(containerId: string, port: number): Promise<void>;
}

export interface ExposePortOptions {
  assertCurrent?: () => void;
  /** Entra ID email allowlist — the exposed URL requires sign-in by one of these. */
  entraEmails?: string[];
  /** Open the port with no auth (public internet). Opt-in only; never a default. */
  anonymous?: boolean;
}

export interface ExposedPort {
  port: number;
  /** Public URL for the port, if the backend assigned one. */
  url?: string;
}
