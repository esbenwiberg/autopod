import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statfsSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import type Database from 'better-sqlite3';
import type { Logger } from 'pino';
import { type BackupReceipt, databaseIdentity, parseBackupReceipt } from './backup-verification.js';

type SnapshotEvidence = Pick<BackupReceipt, 'watermark' | 'sha256'>;

function verifySnapshot(pendingPath: string): Promise<SnapshotEvidence> {
  // tsup bundles this module at the dist root. Source tests use the same built worker.
  const entry = import.meta.url.endsWith('.ts')
    ? '../../dist/db/backup-worker.js'
    : './db/backup-worker.js';
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL(entry, import.meta.url), {
      workerData: pendingPath,
      execArgv: [],
    });
    let evidence: SnapshotEvidence | undefined;
    let failure: Error | undefined;
    worker.once('message', (message: SnapshotEvidence) => {
      evidence = message;
    });
    worker.once('error', (err) => {
      failure = err;
    });
    // Wait for the worker to release the file before either publishing or deleting it.
    worker.once('exit', (code) => {
      if (failure) return reject(failure);
      if (code !== 0 || !evidence?.watermark || !/^[a-f0-9]{64}$/.test(evidence.sha256))
        return reject(new Error(`Backup worker exited without verified evidence (code ${code})`));
      resolve(evidence);
    });
  });
}

interface BackupManagerOptions {
  intervalMs?: number;
  retain?: number;
  now?: () => number;
  availableBytes?: () => number;
  reserveBytes?: number;
}
export function createDbBackupManager(
  db: Database.Database,
  dbPath: string,
  logger: Logger,
  opts: BackupManagerOptions = {},
) {
  const intervalMs = opts.intervalMs ?? 900_000;
  const retain = opts.retain ?? 4;
  if (
    !Number.isSafeInteger(intervalMs) ||
    intervalMs <= 0 ||
    !Number.isSafeInteger(retain) ||
    retain < 1
  )
    throw new Error('Invalid backup interval or retention');
  const sourceIdentity = databaseIdentity(db.name);
  let requestedIdentity: string | null = null;
  try {
    requestedIdentity = databaseIdentity(dbPath);
  } catch {
    /* actionable error below */
  }
  if (sourceIdentity !== requestedIdentity)
    throw new Error('Backup path does not identify the active database');
  const backupDir = path.join(path.dirname(path.resolve(dbPath)), 'backups');
  mkdirSync(backupDir, { recursive: true });
  const prefix = `autopod-${sourceIdentity.slice(0, 16)}-`;
  const now = opts.now ?? Date.now;
  const availableBytes =
    opts.availableBytes ??
    (() => {
      const disk = statfsSync(backupDir);
      return disk.bavail * disk.bsize;
    });
  let timer: ReturnType<typeof setInterval> | undefined;
  let inFlight: Promise<void> | undefined;
  let failure: string | null = null;
  function receipts(): BackupReceipt[] {
    return readdirSync(backupDir)
      .filter((file) => file.startsWith(prefix) && file.endsWith('.db.json'))
      .flatMap((file) => {
        try {
          const receipt = parseBackupReceipt(readFileSync(path.join(backupDir, file), 'utf8'));
          return receipt.sourceIdentity === sourceIdentity &&
            receipt.file.startsWith(prefix) &&
            file === `${receipt.file}.json` &&
            statSync(path.join(backupDir, receipt.file)).size === receipt.bytes
            ? [receipt]
            : [];
        } catch {
          return [];
        }
      })
      .sort((a, b) => a.completedAt.localeCompare(b.completedAt) || a.file.localeCompare(b.file));
  }
  function headroom() {
    // Online backups must leave room for both a snapshot and continued WAL growth.
    return {
      availableBytes: availableBytes(),
      requiredBytes:
        Math.max(
          statSync(dbPath).size,
          Number(db.pragma('page_count', { simple: true })) *
            Number(db.pragma('page_size', { simple: true })),
        ) *
          2 +
        (opts.reserveBytes ?? 128 * 1024 * 1024),
    };
  }
  function getStatus() {
    const latest = receipts().at(-1) ?? null;
    const disk = headroom();
    const ageMs = latest ? now() - Date.parse(latest.completedAt) : null;
    const state =
      disk.availableBytes < disk.requiredBytes
        ? 'low_headroom'
        : failure
          ? 'failed'
          : !latest
            ? 'missing'
            : ageMs === null || ageMs < 0 || ageMs > intervalMs * 2
              ? 'stale'
              : 'fresh';
    return {
      state,
      sourceIdentity,
      sourceMatches: true,
      latest,
      ageMs,
      ...disk,
      failure,
      inFlight: !!inFlight,
    };
  }
  function runOnce() {
    inFlight ??= backup().finally(() => {
      inFlight = undefined;
    });
    return inFlight;
  }
  async function backup() {
    const started = now();
    const file = `${prefix}${started}-${randomUUID()}.db`;
    const finalPath = path.join(backupDir, file);
    const pendingPath = `${finalPath}.pending`;
    try {
      const disk = headroom();
      if (disk.availableBytes < disk.requiredBytes)
        throw new Error('Insufficient backup disk headroom');
      await db.backup(pendingPath);
      chmodSync(pendingPath, 0o600);
      const { watermark, sha256 } = await verifySnapshot(pendingPath);
      const receipt: BackupReceipt = {
        version: 2,
        sourceIdentity,
        file,
        startedAt: new Date(started).toISOString(),
        completedAt: new Date(now()).toISOString(),
        sha256,
        bytes: statSync(pendingPath).size,
        watermark,
      };
      renameSync(pendingPath, finalPath);
      writeFileSync(`${finalPath}.json.pending`, JSON.stringify(receipt), { mode: 0o600 });
      renameSync(`${finalPath}.json.pending`, `${finalPath}.json`);
      failure = null;
      // Only finalized, verified snapshots of this exact source are eligible.
      for (const old of receipts().slice(0, -retain)) {
        rmSync(path.join(backupDir, old.file));
        rmSync(path.join(backupDir, `${old.file}.json`));
      }
      logger.info({ sourceIdentity, elapsedMs: now() - started }, 'Active DB backup verified');
    } catch (err) {
      failure = err instanceof Error ? err.message : 'Backup failed';
      logger.error({ err, sourceIdentity }, 'DB backup failed');
    } finally {
      // Even a read-only connection can create WAL sidecars. Clean only this
      // attempt's files, after the verifier has exited and closed the snapshot.
      for (const temporary of [
        pendingPath,
        `${pendingPath}-shm`,
        `${pendingPath}-wal`,
        `${finalPath}.json.pending`,
      ]) {
        try {
          rmSync(temporary, { force: true });
        } catch (err) {
          logger.warn({ err, sourceIdentity }, 'Could not remove temporary backup file');
        }
      }
    }
  }
  return {
    runOnce,
    getStatus,
    start() {
      if (timer) return;
      void runOnce();
      timer = setInterval(() => {
        void runOnce();
      }, intervalMs);
      timer.unref();
    },
    async stop() {
      if (timer) clearInterval(timer);
      timer = undefined;
      await inFlight;
    },
  };
}
export type DbBackupManager = ReturnType<typeof createDbBackupManager>;
