import { parentPort, workerData } from 'node:worker_threads';
import Database from 'better-sqlite3';
import {
  assertBackupIntegrity,
  type BackupReceipt,
  databaseWatermark,
  fileChecksum,
} from './backup-verification.js';

// Only the pending copy crosses this boundary. The daemon owns the live connection,
// publication and retention, even when verification fails.
if (!parentPort || typeof workerData !== 'string') throw new Error('Expected a backup snapshot');
const snapshot = new Database(workerData, { readonly: true, fileMustExist: true });
let watermark: BackupReceipt['watermark'];
try {
  assertBackupIntegrity(snapshot);
  watermark = databaseWatermark(snapshot);
} finally {
  snapshot.close();
}
parentPort.postMessage({ watermark, sha256: await fileChecksum(workerData) });
