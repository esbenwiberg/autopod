import { AutopodError } from '@autopod/shared';
import {
  CHECKPOINT_CAPTURE_NOT_DISPATCHED,
  CHECKPOINT_CAPTURE_UNVERIFIED,
  type WorkspaceCheckpointResult,
} from '../worktrees/sandbox-workspace-checkpoint.js';
import type {
  CapturedSavedCheckpoint,
  CaptureSavedCheckpoint,
  SavedCheckpointWitness,
} from './saved-checkpoint-capture.js';
import { ValidationSupersededError } from './validation-ownership.js';

export type CheckpointReason = 'interval' | 'completion' | 'destructive' | 'reconcile';

export interface WorkspaceFingerprint {
  head: string;
  tree: string;
  dirty: boolean;
}

export interface CheckpointTelemetry {
  podId: string;
  phase: string;
  reason: CheckpointReason;
  durationMs: number;
  attempts: number;
  bytes?: number;
  chunks?: number;
  semaphoreWaitMs: number;
  azureRequestId?: string;
  savedCapture?: 'receipt-write-rejected';
}

export interface CheckpointRecord {
  /** Host capture/import time, distinct from successful original-branch promotion. */
  capturedAt?: string;
  podId: string;
  sequence: number;
  fingerprint: WorkspaceFingerprint;
  result: WorkspaceCheckpointResult;
  verifiedAt: string | null;
  attempts: number;
  error: WorkspaceCheckpointResult['error'];
}

export interface CheckpointRecordStore {
  list?(podId: string): Promise<CheckpointRecord[]>;
  /** Only positive fallback emits a diagnostic; existing stores return void. */
  save(
    record: CheckpointRecord,
    captured?: CapturedSavedCheckpoint,
    onReceiptWriteRejected?: () => void,
  ): Promise<void>;
  latest(podId: string): Promise<CheckpointRecord | null>;
  latestVerified(podId: string): Promise<CheckpointRecord | null>;
  incomplete(): Promise<CheckpointRecord[]>;
}

export interface WorkspaceCheckpointControllerDependencies {
  captureAuthority(podId: string, reason: CheckpointReason): () => void;
  observe(podId: string, assertCurrent: () => void): Promise<WorkspaceFingerprint>;
  checkpoint(
    podId: string,
    reason: CheckpointReason,
    sequence: number,
    assertCurrent: () => void,
  ): Promise<WorkspaceCheckpointResult>;
  records: CheckpointRecordStore;
  captureSavedCheckpoint?: CaptureSavedCheckpoint;
  now?: () => number;
  random?: () => number;
  sleep?: (ms: number) => Promise<void>;
  emit?: (event: CheckpointTelemetry) => void;
  onDurabilityDegraded?: (podId: string, ageMs: number) => void;
  intervalMs?: number;
  durabilityLeaseMs?: number;
  maxConcurrent?: number;
  retryDelaysMs?: readonly number[];
  /** Resume a host-imported checkpoint without reading the sandbox again. */
  materializeImported?: (
    record: CheckpointRecord,
    assertCurrent: () => void,
  ) => Promise<WorkspaceCheckpointResult>;
}

export interface CheckpointDecision {
  checkpointed: boolean;
  degraded: boolean;
  result?: WorkspaceCheckpointResult;
}

function sameFingerprint(a: WorkspaceFingerprint, b: WorkspaceFingerprint): boolean {
  return a.head === b.head && a.tree === b.tree && a.dirty === b.dirty;
}

/**
 * Serializes Git checkpoint work outside pod-manager. It deliberately coalesces
 * duplicate requests and only retries failures explicitly marked retryable.
 */
export class WorkspaceCheckpointController {
  private readonly inFlight = new Map<
    string,
    { promise: Promise<CheckpointDecision>; assertCurrent: () => void; reason: CheckpointReason }
  >();
  private readonly uncertainCapture = new Set<string>();
  private readonly lastFingerprint = new Map<string, WorkspaceFingerprint>();
  private readonly lastAttemptAt = new Map<string, number>();
  private active = 0;
  private readonly waiters: Array<() => void> = [];
  private readonly sequenceByPod = new Map<string, number>();
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly intervalMs: number;
  private readonly durabilityLeaseMs: number;
  private readonly maxConcurrent: number;
  private readonly retryDelaysMs: readonly number[];

  constructor(private readonly deps: WorkspaceCheckpointControllerDependencies) {
    this.now = deps.now ?? Date.now;
    this.random = deps.random ?? Math.random;
    this.sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.intervalMs = deps.intervalMs ?? 30_000;
    this.durabilityLeaseMs = deps.durabilityLeaseMs ?? 120_000;
    this.maxConcurrent = deps.maxConcurrent ?? 2;
    this.retryDelaysMs = deps.retryDelaysMs ?? [250, 1_000, 4_000];
  }

  private authority(podId: string, reason: CheckpointReason, caller?: () => void) {
    const captured = this.deps.captureAuthority(podId, reason);
    const check = () => {
      captured();
      caller?.();
    };
    check();
    return check;
  }

  async poll(podId: string, caller?: () => void): Promise<CheckpointDecision> {
    const assertCurrent = this.authority(podId, 'interval', caller);
    const fingerprint = await this.deps.observe(podId, assertCurrent);
    assertCurrent();
    const previous = this.lastFingerprint.get(podId);
    const changed =
      fingerprint.dirty &&
      (!previous ||
        previous.head !== fingerprint.head ||
        previous.tree !== fingerprint.tree ||
        !previous.dirty);
    this.lastFingerprint.set(podId, fingerprint);
    const elapsed = this.now() - (this.lastAttemptAt.get(podId) ?? 0);
    if (!changed || elapsed < this.intervalMs) return this.degradedDecision(podId, fingerprint);
    return this.run(podId, 'interval', fingerprint, assertCurrent);
  }

  async request(
    podId: string,
    reason: Exclude<CheckpointReason, 'interval'>,
    fingerprint?: WorkspaceFingerprint,
    caller?: () => void,
    options?: { freshAfterInterval: boolean },
  ): Promise<CheckpointDecision> {
    const assertCurrent = this.authority(podId, reason, caller);
    if (options?.freshAfterInterval) {
      const predecessor = this.inFlight.get(podId);
      if (predecessor) {
        if (predecessor.reason !== 'interval')
          throw new Error('Another workspace preservation is still in flight');
        // Drain the exact interval; never take its receipt as post-stop evidence.
        // Transport failure is not evidence that the preceding guest command exited.
        try {
          const prior = await predecessor.promise;
          if (
            !prior.checkpointed &&
            prior.result?.error?.code !== CHECKPOINT_CAPTURE_NOT_DISPATCHED
          )
            throw new Error('Interval checkpoint settlement is unverified');
        } catch (error) {
          if (!(error instanceof ValidationSupersededError)) throw error;
        }
        assertCurrent();
      }
      if (this.inFlight.has(podId))
        throw new Error('Another workspace preservation took ownership during interval drain');
      return this.start(podId, reason, undefined, assertCurrent);
    }
    const observed = fingerprint ?? (await this.deps.observe(podId, assertCurrent));
    assertCurrent();
    return this.run(podId, reason, observed, assertCurrent);
  }

  async mayDestroy(podId: string): Promise<boolean> {
    if (await this.hasUnverifiedCapture(podId)) return false;
    const record = await this.deps.records.latestVerified(podId);
    const age = record?.verifiedAt
      ? this.now() - new Date(record.verifiedAt).getTime()
      : Number.POSITIVE_INFINITY;
    return age <= this.durabilityLeaseMs;
  }

  /** Startup-safe reconciliation: only materialize already host-imported proof. */
  async reconcileIncomplete(): Promise<void> {
    for (const record of await this.deps.records.incomplete()) {
      if (
        !record.result.hostImported ||
        !record.result.lineageVerified ||
        !this.deps.materializeImported
      )
        continue;
      const assertCurrent = this.authority(record.podId, 'reconcile');
      const result = await this.deps.materializeImported(record, assertCurrent);
      assertCurrent();
      const verified = result.lineageVerified && result.promoted && result.materialized;
      await this.deps.records.save({
        ...record,
        result,
        error: result.error,
        verifiedAt: verified ? new Date(this.now()).toISOString() : null,
      });
    }
  }

  private async degradedDecision(
    podId: string,
    fingerprint: WorkspaceFingerprint,
  ): Promise<CheckpointDecision> {
    if (!fingerprint.dirty) return { checkpointed: false, degraded: false };
    const record = await this.deps.records.latestVerified(podId);
    // The lease measures how long work has gone unprotected. When the newest verified
    // checkpoint already covers the live tree, nothing is unprotected however old it is.
    if (record && sameFingerprint(record.fingerprint, fingerprint))
      return { checkpointed: false, degraded: false };
    const age = record?.verifiedAt
      ? this.now() - new Date(record.verifiedAt).getTime()
      : Number.POSITIVE_INFINITY;
    if (age > this.durabilityLeaseMs) {
      this.deps.onDurabilityDegraded?.(podId, age);
      return { checkpointed: false, degraded: true };
    }
    return { checkpointed: false, degraded: false };
  }

  private run(
    podId: string,
    reason: CheckpointReason,
    fingerprint: WorkspaceFingerprint,
    assertCurrent: () => void,
  ): Promise<CheckpointDecision> {
    assertCurrent();
    const current = this.inFlight.get(podId);
    if (current) {
      current.assertCurrent();
      return current.promise;
    }
    return this.start(podId, reason, fingerprint, assertCurrent);
  }

  private start(
    podId: string,
    reason: CheckpointReason,
    fingerprint: WorkspaceFingerprint | undefined,
    assertCurrent: () => void,
  ): Promise<CheckpointDecision> {
    const promise = this.execute(podId, reason, fingerprint, assertCurrent).finally(() =>
      this.inFlight.delete(podId),
    );
    this.inFlight.set(podId, { promise, assertCurrent, reason });
    return promise;
  }

  private async acquire(): Promise<number> {
    const started = this.now();
    if (this.active >= this.maxConcurrent) {
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    } else {
      this.active++;
    }
    return this.now() - started;
  }

  private release(): void {
    const next = this.waiters.shift();
    if (next) next();
    else this.active--;
  }

  private async hasUnverifiedCapture(podId: string): Promise<boolean> {
    return (
      this.uncertainCapture.has(podId) ||
      (await this.deps.records.latest(podId))?.error?.code === CHECKPOINT_CAPTURE_UNVERIFIED ||
      this.uncertainCapture.has(podId)
    );
  }

  private async nextSequence(podId: string): Promise<number> {
    const current = this.sequenceByPod.get(podId);
    const previous = current ?? (await this.deps.records.latest(podId))?.sequence ?? 0;
    const next = previous + 1;
    this.sequenceByPod.set(podId, next);
    return next;
  }

  private async execute(
    podId: string,
    reason: CheckpointReason,
    fingerprint: WorkspaceFingerprint | undefined,
    assertCurrent: () => void,
  ): Promise<CheckpointDecision> {
    assertCurrent();
    const waitMs = await this.acquire();
    const started = this.now();
    this.lastAttemptAt.set(podId, started);
    let attempts = 0;
    let result: WorkspaceCheckpointResult;
    let shouldRetry = true;
    try {
      assertCurrent();
      if (await this.hasUnverifiedCapture(podId))
        throw new AutopodError(
          'A previous Sandbox checkpoint capture has no verified exit; original workspace retained',
          CHECKPOINT_CAPTURE_UNVERIFIED,
          409,
        );
      assertCurrent();
      const observed = fingerprint ?? (await this.deps.observe(podId, assertCurrent));
      assertCurrent();
      let witness: SavedCheckpointWitness | undefined;
      let requestedSequence: number;
      do {
        attempts++;
        assertCurrent();
        requestedSequence = await this.nextSequence(podId);
        assertCurrent();
        // Only a freshly dispatched completion capture can produce this proof.
        witness =
          reason === 'completion'
            ? this.deps.captureSavedCheckpoint?.(podId, assertCurrent)
            : undefined;
        result = await this.deps.checkpoint(podId, reason, requestedSequence, assertCurrent);
        if (result.error?.code === CHECKPOINT_CAPTURE_UNVERIFIED) {
          this.uncertainCapture.add(podId);
          // This is a receipt of uncertainty for an attempted capture, not a
          // source mutation or verified proof. Keep it even after owner drift.
          await this.deps.records.save({
            podId,
            sequence: requestedSequence,
            fingerprint: observed,
            result,
            attempts,
            verifiedAt: null,
            error: result.error,
          });
          throw new AutopodError(result.error.message, result.error.code, 409);
        }
        try {
          assertCurrent();
        } catch (error) {
          if (
            reason === 'interval' &&
            result.error &&
            result.error.code !== CHECKPOINT_CAPTURE_NOT_DISPATCHED &&
            error instanceof ValidationSupersededError
          )
            throw new Error('Superseded interval checkpoint settlement is unverified', {
              cause: error,
            });
          throw error;
        }
        shouldRetry = !!result.error?.retryable && attempts <= this.retryDelaysMs.length;
        if (!shouldRetry) break;
        const base = this.retryDelaysMs[attempts - 1] ?? 0;
        await this.sleep(Math.floor(base * (0.5 + this.random())));
        assertCurrent();
      } while (shouldRetry);
      const verified = result.lineageVerified && result.promoted && result.materialized;
      const captured =
        verified && result.sequence === requestedSequence && witness ? await witness(result) : null;
      assertCurrent();
      const record = {
        podId,
        sequence: result.sequence,
        fingerprint: observed,
        result,
        attempts,
        verifiedAt: verified ? new Date(this.now()).toISOString() : null,
        error: result.error,
      };
      let savedCapture: CheckpointTelemetry['savedCapture'];
      if (captured) {
        await this.deps.records.save(record, captured, () => {
          savedCapture = 'receipt-write-rejected';
        });
      } else {
        await this.deps.records.save(record);
      }
      this.deps.emit?.({
        podId,
        phase: result.error?.phase ?? 'complete',
        ...(savedCapture ? { savedCapture } : {}),
        reason,
        durationMs: this.now() - started,
        attempts,
        semaphoreWaitMs: waitMs,
      });
      return { checkpointed: verified, degraded: !verified, result };
    } finally {
      this.release();
    }
  }
}
