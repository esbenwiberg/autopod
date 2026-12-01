import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import type { DaemonPreviousRunHealth, DaemonProcessHealth } from '@autopod/shared';
import type { Logger } from 'pino';

const SAMPLE_INTERVAL_MS = 15_000;
/** Resident memory at or above this share of host memory points to an out-of-memory kill. */
const MEMORY_EXHAUSTION_SHARE = 0.75;

interface StoredRun {
  pid: number;
  startedAt: string;
  lastSeenAt: string;
  rssBytes: number;
  hostMemoryBytes: number;
  stopRequestedAt: string | null;
}

export interface DaemonRunSample {
  now: Date;
  rssBytes: number;
  hostMemoryBytes: number;
}

export interface DaemonRunRecordOptions {
  /** Record file. It must belong to exactly one daemon: claim the daemon lifetime first. */
  file: string;
  logger: Logger;
  intervalMs?: number;
  sample?: () => DaemonRunSample;
}

export interface DaemonRunRecord {
  /** How the process before this one ended; null when no readable record exists. */
  readonly previousRun: DaemonPreviousRunHealth | null;
  /** A sentence for operators when the previous process ended without a stop request. */
  readonly unexpectedRestart: string | null;
  health(): DaemonProcessHealth;
  /**
   * Record that a stop was requested. Call it when shutdown begins: a process
   * killed while it drains was still stopped on purpose.
   */
  markStopRequested(): void;
  stop(): void;
}

function processSample(): DaemonRunSample {
  return {
    now: new Date(),
    rssBytes: process.memoryUsage().rss,
    hostMemoryBytes: os.totalmem(),
  };
}

function readStoredRun(file: string): StoredRun | null {
  let parsed: Partial<StoredRun>;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<StoredRun>;
  } catch {
    return null;
  }
  const dates = [parsed.startedAt, parsed.lastSeenAt];
  if (
    typeof parsed.pid !== 'number' ||
    typeof parsed.rssBytes !== 'number' ||
    typeof parsed.hostMemoryBytes !== 'number' ||
    !dates.every((value) => typeof value === 'string' && !Number.isNaN(Date.parse(value))) ||
    (parsed.stopRequestedAt !== null && typeof parsed.stopRequestedAt !== 'string')
  )
    return null;
  return parsed as StoredRun;
}

function gibibytes(bytes: number): string {
  return (bytes / 1024 ** 3).toFixed(1);
}

/** Describe an unexpected end of the previous run, stating only what was recorded. */
export function describeUnexpectedRestart(previous: DaemonPreviousRunHealth | null): string | null {
  if (previous?.ended !== 'unexpected') return null;
  const memory = `${gibibytes(previous.rssBytes)} GiB of ${gibibytes(previous.hostMemoryBytes)} GiB host memory`;
  const exhausted =
    previous.hostMemoryBytes > 0 &&
    previous.rssBytes / previous.hostMemoryBytes >= MEMORY_EXHAUSTION_SHARE;
  return `The previous daemon process ended without a stop request (crash or kill). It was last seen at ${previous.lastSeenAt} using ${memory}${
    exhausted ? ', which points to the host running out of memory' : ''
  }.`;
}

/**
 * Keeps a small record of the running daemon process next to its database, so
 * the next start can tell a requested restart from a crash, a kill or a host
 * out-of-memory kill. A killed process cannot report its own end: the record
 * therefore carries a periodic memory sample, and a missing stop request is
 * the evidence.
 */
export function startDaemonRunRecord(options: DaemonRunRecordOptions): DaemonRunRecord {
  const { file, logger } = options;
  const sample = options.sample ?? processSample;
  const stored = readStoredRun(file);
  const previousRun: DaemonPreviousRunHealth | null = stored && {
    ended: stored.stopRequestedAt ? 'stopped' : 'unexpected',
    startedAt: stored.startedAt,
    lastSeenAt: stored.lastSeenAt,
    rssBytes: stored.rssBytes,
    hostMemoryBytes: stored.hostMemoryBytes,
  };
  const unexpectedRestart = describeUnexpectedRestart(previousRun);

  const first = sample();
  const current: StoredRun = {
    pid: process.pid,
    startedAt: first.now.toISOString(),
    lastSeenAt: first.now.toISOString(),
    rssBytes: first.rssBytes,
    hostMemoryBytes: first.hostMemoryBytes,
    stopRequestedAt: null,
  };
  let writable = true;
  const write = () => {
    if (!writable) return;
    try {
      // Replace atomically: a kill during the write must not destroy the evidence.
      writeFileSync(`${file}.tmp`, JSON.stringify(current), { mode: 0o600 });
      renameSync(`${file}.tmp`, file);
    } catch (err) {
      // Diagnostics only. Never let an unwritable record stop the daemon.
      writable = false;
      logger.warn({ err, file }, 'Daemon run record is unavailable');
    }
  };
  const observe = () => {
    const next = sample();
    current.lastSeenAt = next.now.toISOString();
    current.rssBytes = next.rssBytes;
    current.hostMemoryBytes = next.hostMemoryBytes;
  };
  write();
  const timer = setInterval(() => {
    observe();
    write();
  }, options.intervalMs ?? SAMPLE_INTERVAL_MS);
  timer.unref();

  if (unexpectedRestart) logger.warn({ previousRun }, unexpectedRestart);

  return {
    previousRun,
    unexpectedRestart,
    health: () => {
      const now = sample();
      return { rssBytes: now.rssBytes, hostMemoryBytes: now.hostMemoryBytes, previousRun };
    },
    markStopRequested: () => {
      clearInterval(timer);
      observe();
      current.stopRequestedAt = current.lastSeenAt;
      write();
    },
    stop: () => clearInterval(timer),
  };
}
