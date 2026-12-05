import type { NativeGoalProcessIdentity, RuntimeInventoryExactObservation } from '@autopod/shared';
import type { ContainerStartOptions } from '../interfaces/container-manager.js';
import type { SandboxResourceTier } from './sandbox-tiers.js';

/**
 * Seam over the Azure Container Apps **Sandboxes** preview data-plane.
 *
 * Every preview-SDK touchpoint lives behind this interface so that
 * `SandboxContainerManager` — which holds all the mapping logic (tier selection,
 * egress-policy translation, exec/file/extract semantics, streaming fallback,
 * suspend/resume) — is fully unit-testable without Azure. The only thing the
 * feasibility spike needs to finalize is a single adapter class
 * (`AzureSandboxApiClient`) that implements this interface.
 *
 * This is the TypeScript mirror of `spikes/aca-sandbox/sandbox_client.py`. It is
 * intentionally **id-based** (not handle-based) so a daemon restart can operate
 * on a sandbox purely by its id, with no in-memory handle to rehydrate (see
 * `pods/reconciler.ts`).
 */

/** Resource tier from the single sandbox catalog (`sandbox-tiers.ts`). */
export type { SandboxResourceTier };

export interface SandboxEgressRule {
  pattern: string;
  action: 'Allow' | 'Deny';
}

/**
 * Per-sandbox egress policy. `defaultAction` is the fallthrough; `hostRules` are
 * evaluated in order. The native equivalent of the Docker backend's
 * iptables/HAProxy machinery — no proxy needed.
 */
export interface SandboxEgressPolicy {
  defaultAction: 'Allow' | 'Deny';
  hostRules: SandboxEgressRule[];
  /** Managed attempts require inspection of HTTP and non-HTTP traffic. */
  trafficInspection?: 'Full';
}

export interface SandboxRegistryCredentials {
  username: string;
  token: string;
}

export interface CreateSandboxOptions {
  /** One create request: record intent immediately before send, ID before polling. */
  allocationObserver?: { beforeSend(): void; accepted(id: string): void };

  /** Managed mode binds Azure discovery to this immutable execution spec. */
  managedSpecDigest?: string;
  image: string;
  tier: SandboxResourceTier;
  egressPolicy: SandboxEgressPolicy;
  /** Autopod pod that owns this sandbox, used for Azure-side diagnosis. */
  podId: string;
  /** Environment for the sandbox's main process. */
  env?: Record<string, string>;
}

export interface SandboxExecOptions {
  beforeSend?: () => void;
  /** Cleanup must not spend the normal data-plane rejection/backoff budget. */
  singleAttempt?: boolean;
  /** After send, report any missing command result as unknown execution. */
  fenceBufferedReplay?: boolean;
  /** Refuse all provider redirects for this exact-resource invocation. */
  rejectRedirect?: boolean;
  /** Opt-in bounded, one-send execution; unsupported clients must not receive it. */
  maxOutputBytes?: number;
  onProcessCreated?: (identity: NativeGoalProcessIdentity) => void;
  onProcessStarted?: (identity: NativeGoalProcessIdentity) => void;
  assertObservedProcessOwner?: (identity: NativeGoalProcessIdentity) => void;
  cwd?: string;
  timeoutMs?: number;
  /** Run the command as this user inside the sandbox (e.g. 'root'). */
  user?: string;
  /** Extra env vars for this exec, in addition to the sandbox's main-process env. */
  env?: Record<string, string>;
  /** Attach writable stdin for long-lived RPC subprocesses. Default false. */
  stdin?: boolean;
  /** Internal hook used by ContainerManager to bind the stdin WebSocket writer. */
  onStdinWriter?: (write: (data: Buffer) => void) => void;
  /** Internal hook used by ContainerManager to terminate the remote exec process. */
  onCancelReady?: (cancel: () => Promise<void>) => void;
}

export interface SandboxExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export interface SandboxExecChunk {
  stdout?: string;
  stderr?: string;
  /** Present on the final chunk only. */
  exitCode?: number;
}

export interface SandboxFileInfo {
  name: string;
  path: string;
  size?: number;
  isDirectory: boolean;
  modifiedAt?: string;
  mode?: string;
}

export interface SandboxFileWriteOptions {
  timeoutMs?: number;
  singleAttempt?: boolean;
  rejectRedirect?: boolean;
  beforeSend?: () => void;
}

export interface SandboxDirListing {
  path: string;
  entries: SandboxFileInfo[];
}

export interface SandboxTerminalOptions {
  assertCurrent?: () => void;
  cols: number;
  rows: number;
  /**
   * Shell one-liner to run as the interactive session (e.g. the tmux-reattach
   * command). Staged as an executable wrapper script because the exec-stream
   * `command` field is `execve`d literally, not shell-interpreted. Defaults to
   * a bare `/bin/bash` login shell.
   */
  shellCommand?: string;
  env?: Record<string, string>;
}

/**
 * Bidirectional interactive TTY session over the exec-stream WebSocket. Output
 * is the merged TTY stream (stdout+stderr).
 */
export interface SandboxTerminalSession {
  onData(listener: (chunk: Buffer) => void): void;
  onExit(listener: (exitCode: number) => void): void;
  onError(listener: (err: Error) => void): void;
  write(data: Buffer): void;
  resize(cols: number, rows: number): void;
  close(): void;
}

/**
 * Auth mode for an exposed sandbox port. `anonymous` opens the public URL to the
 * internet (opt-in, ideally IP-fenced); `entra` requires Entra ID sign-in from
 * one of `emails`.
 */
export type SandboxPortAuth =
  | { mode: 'anonymous' }
  | { mode: 'entra'; emails: string[]; tenantId: string };

/** A port exposed on a sandbox, with the platform-assigned public URL. */
export interface SandboxExposedPort {
  /** The in-sandbox application port. */
  port: number;
  /** Host-side port, when the platform reports one. */
  hostPort?: number;
  /** `Http` | `Http2`. */
  protocol?: string;
  /** Public URL the platform assigned for this port. */
  url?: string;
}

/** A point-in-time snapshot of a sandbox, usable as a create source. */
export interface SandboxSnapshot {
  id: string;
}

export type SandboxStatus = 'running' | 'stopped' | 'deleted' | 'unknown';

/**
 * A sandbox as returned by a group-wide listing. This is the only view that can
 * see Azure-side objects the daemon's DB has lost track of, so it deliberately
 * carries the ownership labels and the creation timestamp — a reaper needs both
 * to decide whether an unreferenced sandbox is ours and old enough to delete.
 */
export interface SandboxDescriptor {
  id: string;
  /** Labels set at create time. `managedBy`/`podId` are autopod's ownership marks. */
  labels: Record<string, string>;
  /** ISO timestamp, when the platform reports one. */
  createdAt?: string;
  /** Raw platform state string (e.g. `Running`, `Stopped`). */
  state?: string;
}

/**
 * A sandbox data-plane failure that is safe to recover by starting a fresh
 * sandbox. This deliberately carries only allowlisted response diagnostics.
 */
export class SandboxInfrastructureError extends Error {
  readonly code = 'AZURE_SANDBOX_TRANSIENT_FORBIDDEN';
  readonly retryable = true;
  readonly source = 'azure-sandbox';

  constructor(
    readonly statusCode: number,
    readonly diagnostics: Record<string, string>,
  ) {
    super(
      `Azure Sandboxes data plane returned an empty ${statusCode} after exhausting the transport retry budget`,
    );
    this.name = 'SandboxInfrastructureError';
  }
}

export interface SandboxResourceAllocation {
  memoryLimitBytes: number | null;
  cpuLimit: number | null;
}

export interface SandboxApiClient {
  readonly executionResourceScope?: string;
  readonly readyDiskImageId?: string;
  readonly supportsSandboxCreateBoundary?: boolean;
  readonly supportsExecRecovery?: boolean;
  readonly supportsBoundedExec?: boolean;
  /** Optional maintained proof of all supervisor prerequisites for the exact resource,
   * immutable admitted image and owning backend. Transport support alone is not proof. */
  hasOrdinaryCodexReceiptQualification?(sandboxId: string): boolean;
  terminateRecordedExec?(identity: NativeGoalProcessIdentity): Promise<number>;
  /** Fresh sandbox-to-disk link and immutable provider image source; null when unverified. */
  getImageDigest?(sandboxId: string): Promise<string | null>;
  /** Fresh provider-observed allocation, never cached spawn requests or tier guesses. */
  getResourceAllocation?(sandboxId: string): Promise<SandboxResourceAllocation>;
  /** Exact label discovery. Missing support fails closed for managed starts. */
  findManagedSandbox?(podId: string, specDigest: string): Promise<string | null>;
  /** Provision a sandbox from an OCI image with an initial egress policy. Returns its id. */
  createSandbox(options: CreateSandboxOptions): Promise<string>;
  createRetainedSandbox?(
    options: CreateSandboxOptions,
    custody: import('../interfaces/container-manager.js').RetainedSandboxCreate,
  ): Promise<string>;
  /** Delete a sandbox. Should be idempotent — a missing sandbox is treated as already destroyed. */
  destroy(sandboxId: string): Promise<void>;
  /** Run a command to completion and return buffered output. */
  exec(
    sandboxId: string,
    command: string[],
    options?: SandboxExecOptions,
  ): Promise<SandboxExecResult>;
  /**
   * Native streaming exec. Optional: when omitted, the manager reports
   * `supportsStreamingExec=false` and rejects long-lived runtime streams.
   */
  execStream?(
    sandboxId: string,
    command: string[],
    options?: SandboxExecOptions,
  ): AsyncIterable<SandboxExecChunk>;
  /**
   * Open an interactive TTY session over the exec-stream WebSocket. Optional:
   * omitted by clients without streaming support (the terminal route then
   * rejects sandbox connections).
   */
  attachTerminal?(
    sandboxId: string,
    options: SandboxTerminalOptions,
  ): Promise<SandboxTerminalSession>;
  writeFile(
    sandboxId: string,
    path: string,
    content: Buffer,
    options?: SandboxFileWriteOptions,
  ): Promise<void>;
  readFile(sandboxId: string, path: string, signal?: AbortSignal): Promise<Buffer>;
  listFiles(sandboxId: string, path: string): Promise<SandboxDirListing>;
  statFile?(sandboxId: string, path: string): Promise<SandboxFileInfo>;
  mkdir?(sandboxId: string, path: string): Promise<void>;
  /** Replace the sandbox's egress policy at runtime. */
  updateEgress(sandboxId: string, policy: SandboxEgressPolicy): Promise<void>;
  /**
   * Expose an in-sandbox port and return its public URL. Optional — omitted by
   * clients without native inbound-port support. `auth` defaults to Entra when
   * omitted (never silently anonymous).
   */
  addPort?(
    sandboxId: string,
    port: number,
    auth?: SandboxPortAuth,
    beforeSend?: () => void,
  ): Promise<SandboxExposedPort>;
  /** Remove a previously exposed port. Idempotent — a missing port is a no-op. */
  removePort?(sandboxId: string, port: number): Promise<void>;
  /**
   * Snapshot a provisioned sandbox for warm-start reuse. Optional — omitted by
   * clients without snapshot support. `name` is stored as a label.
   */
  createSnapshot?(sandboxId: string, name?: string): Promise<SandboxSnapshot>;
  /**
   * Provision a new sandbox from a snapshot (warm resume). The snapshot carries
   * resources/env/egress — the data plane rejects those fields on snapshot
   * creates, so this takes only the snapshot id. Returns the new sandbox id.
   */
  createFromSnapshot?(snapshotId: string): Promise<string>;
  /** Delete a snapshot. Idempotent — a missing snapshot is a no-op. */
  deleteSnapshot?(snapshotId: string): Promise<void>;
  /**
   * Enumerate every sandbox in the configured group. Optional — omitted by
   * clients that cannot list, in which case orphan reaping is disabled rather
   * than silently skipped.
   */
  listSandboxes?(options?: {
    requireComplete: boolean;
    signal?: AbortSignal;
  }): Promise<SandboxDescriptor[]>;
  /** Snapshot-suspend the sandbox (maps to ContainerManager.stop). */
  suspend(sandboxId: string, mode?: 'memory' | 'disk'): Promise<void>;
  /** Resume a suspended sandbox (maps to ContainerManager.start). */
  resume(sandboxId: string, options?: ContainerStartOptions): Promise<void>;
  getStatus(sandboxId: string): Promise<SandboxStatus>;
  observeDisposalAbsence?(sandboxId: string): Promise<boolean>;
  observeInventorySandbox?(
    id: string,
    signal: AbortSignal,
  ): Promise<RuntimeInventoryExactObservation<SandboxDescriptor>>;
  dispatchDisposalDelete?(
    sandboxId: string,
    validate: () => Promise<void>,
    admit: () => void,
  ): Promise<void>;
  observeRestartSandbox?(
    id: string,
    podId: string,
    signal: AbortSignal,
  ): Promise<'stopped' | 'absent' | 'running' | 'unknown'>;
  observeDisposalSandbox?(
    id: string,
    podId: string,
    signal: AbortSignal,
  ): Promise<'stopped' | 'absent' | 'running' | 'deleting' | 'unknown'>;
  hasRestartMutation?(podId: string, ids: string[]): boolean;
  /** Configured provider namespace including endpoint, subscription, group and exact resource ID. */
  getResourceKey?(sandboxId: string): string;
}

// ---------------------------------------------------------------------------
// Pure mapping helpers — no Azure, no SDK. Unit-tested in sandbox-api-client.test.ts.
// ---------------------------------------------------------------------------

/**
 * Translate a network-policy mode + host allowlist into a sandbox egress policy:
 *   - `allow-all`  → default Allow, no rules
 *   - `deny-all`   → default Deny, no rules
 *   - `restricted` → default Deny + one Allow rule per allowed host
 */
export function egressPolicyForMode(
  mode: 'allow-all' | 'deny-all' | 'restricted' | undefined,
  allowedHosts: string[] = [],
): SandboxEgressPolicy {
  switch (mode) {
    case 'deny-all':
      return { defaultAction: 'Deny', hostRules: [] };
    case 'restricted':
      return {
        defaultAction: 'Deny',
        hostRules: allowedHosts.map((host) => ({ pattern: host, action: 'Allow' as const })),
      };
    default:
      return { defaultAction: 'Allow', hostRules: [] };
  }
}
