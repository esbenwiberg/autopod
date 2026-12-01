import { createHash, randomUUID } from 'node:crypto';
import { closeSync, fstatSync, fsyncSync, openSync, readFileSync, writeSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import Database from 'better-sqlite3';
import pino from 'pino';
import { z } from 'zod';
import {
  AzureSandboxApiClient,
  managedDigestLabel,
} from '../containers/azure-sandbox-api-client.js';
import type { SandboxEgressPolicy } from '../containers/sandbox-api-client.js';
import { SandboxContainerManager } from '../containers/sandbox-container-manager.js';
import { loadExistingKey } from '../crypto/credentials-cipher.js';
import { createProviderAccountStore } from '../provider-accounts/provider-account-store.js';
import { qualifyNativeGoal } from './native-goal-qualification.js';
import { readGoalQualificationAuth } from './native-goal-qualification-auth.js';

const absolutePath = z.string().refine(isAbsolute);
const settingsSchema = z.strictObject({
  dbPath: absolutePath,
  secretsKeyPath: absolutePath,
  receiptPath: absolutePath,
  providerAccountId: z.string().regex(/^[a-z0-9._-]{1,80}$/),
  image: z.string().regex(/^[a-z0-9-]+\.azurecr\.io\/autopod\/environment@sha256:[a-f0-9]{64}$/),
  runtimeVersion: z.string().regex(/^\d+\.\d+\.\d+$/),
  model: z.enum(['gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.1-sol', 'gpt-6.1-astra']),
  sandbox: z.strictObject({
    subscriptionId: z.string().uuid(),
    resourceGroup: z.string().min(1),
    location: z.string().min(1),
    sandboxGroup: z.string().min(1),
    readyDiskImageId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
  }),
});
const EXECUTION_MS = 4 * 60_000;

function readPrivateConfig(path: string) {
  const fd = openSync(path, 'r');
  try {
    const info = fstatSync(fd);
    if (
      !info.isFile() ||
      (info.mode & 0o777) !== 0o600 ||
      info.uid !== process.getuid?.() ||
      info.size > 8192
    )
      throw new Error('QUALIFICATION_CONFIG_PERMISSIONS');
    return settingsSchema.parse(JSON.parse(readFileSync(fd, 'utf8')));
  } finally {
    closeSync(fd);
  }
}

async function main() {
  const path = process.argv[2];
  if (process.argv.length !== 3 || !path || !isAbsolute(path) || process.env.POD_ID)
    throw new Error('QUALIFICATION_HOST_OPERATOR_CONFIG_REQUIRED');
  const config = readPrivateConfig(path);
  const fd = openSync(config.receiptPath, 'wx', 0o600);
  const record = (event: Record<string, unknown>) => {
    writeSync(fd, `${JSON.stringify({ at: new Date().toISOString(), ...event })}\n`);
    fsyncSync(fd);
  };
  const runId = `native-goal-qualification-${randomUUID()}`;
  const logger = pino({ level: 'silent' });
  const makeClient = () =>
    new AzureSandboxApiClient({ ...config.sandbox, assumeGroupExists: true }, logger);
  const client = makeClient();
  const freshManager = () => new SandboxContainerManager(makeClient(), logger);
  const manager = new SandboxContainerManager(client, logger);
  const requestHash = createHash('sha256').update(runId).digest('hex');
  const requestLabel = managedDigestLabel(`sha256:${requestHash}`);
  let dispatchAttempted = false;
  let containerId: string | undefined;
  let originalFailure: { error: unknown } | undefined;
  try {
    record({
      stage: 'claimed',
      runId,
      image: config.image,
      accountId: config.providerAccountId,
      model: config.model,
      sandboxGroup: config.sandbox.sandboxGroup,
    });
    const readAuth = (deadline: number) => {
      const db = new Database(config.dbPath, { readonly: true, fileMustExist: true });
      try {
        return readGoalQualificationAuth(
          createProviderAccountStore(db, loadExistingKey(config.secretsKeyPath)).get(
            config.providerAccountId,
          ),
          deadline,
        );
      } finally {
        db.close();
      }
    };
    // Fail without allocating if the account is unavailable or about to expire. Re-read
    // after allocation, which can take longer on a cold image. Never refresh or persist it.
    readAuth(Date.now() + EXECUTION_MS);
    const policy: SandboxEgressPolicy = {
      defaultAction: 'Deny',
      trafficInspection: 'Full',
      hostRules: ['chatgpt.com', '*.chatgpt.com'].map((pattern) => ({ pattern, action: 'Allow' })),
    };
    const created = await client.createRetainedSandbox(
      { image: config.image, podId: runId, tier: 'M', egressPolicy: policy },
      {
        requestHash,
        assertCurrent() {
          if (containerId) throw new Error('QUALIFICATION_DUPLICATE_CREATE');
          if (!dispatchAttempted) {
            record({ stage: 'create-intent', runId, requestHash });
            dispatchAttempted = true;
          }
        },
        acceptCreated(id) {
          if (!/^[\w-]{1,128}$/.test(id) || containerId)
            throw new Error('QUALIFICATION_SANDBOX_ID_UNCONFIRMED');
          record({ stage: 'sandbox-created', runId, containerId: id });
          containerId = id;
        },
        assertCandidate(id) {
          if (id !== containerId) throw new Error('QUALIFICATION_SANDBOX_ID_UNCONFIRMED');
        },
      },
    );
    if (created !== containerId) throw new Error('QUALIFICATION_SANDBOX_ID_UNCONFIRMED');
    await client.updateEgress(created, policy);
    record({ stage: 'egress-confirmed', containerId });
    const deadline = Date.now() + EXECUTION_MS;
    const evidence = await qualifyNativeGoal({
      manager,
      freshManager,
      containerId: created,
      image: config.image,
      runtimeVersion: config.runtimeVersion,
      model: config.model,
      auth: readAuth(deadline),
      deadline,
      recordProcess(identity) {
        record({ stage: 'process-created', containerId: created, identity });
      },
      recordProgress(phase, counters) {
        record({ stage: 'proof-progress', phase, ...counters });
      },
    });
    record({ stage: 'protocol-proof', evidence });
  } catch (error) {
    originalFailure = { error };
  }
  try {
    if (dispatchAttempted) {
      const inventory = await client.listSandboxes({ requireComplete: true });
      const candidates = inventory.filter(
        ({ labels }) =>
          labels.managedBy === 'autopod' &&
          labels.podId === runId &&
          labels.savedHostRequest === requestLabel,
      );
      if (!containerId || candidates.length !== 1 || candidates[0]?.id !== containerId)
        throw new Error('QUALIFICATION_SANDBOX_OWNERSHIP_UNCONFIRMED');
      await manager.kill(containerId);
      if ((await manager.getStatus(containerId)) !== 'deleted')
        throw new Error('QUALIFICATION_SANDBOX_DELETE_UNCONFIRMED');
      record({ stage: 'sandbox-deleted', containerId });
    }
  } catch {
    record({ stage: 'cleanup-unconfirmed', containerId });
    throw new Error('QUALIFICATION_SANDBOX_DELETE_UNCONFIRMED');
  } finally {
    closeSync(fd);
  }
  if (originalFailure) throw originalFailure.error;
  console.log(
    'Native Goal qualification protocol proof recorded; no acceptance state was changed.',
  );
}

await main().catch((error: unknown) => {
  // RPC, transport, config and credential errors can carry private values.
  const code =
    error instanceof Error && /^QUALIFICATION_[A-Z_]+$/.test(error.message)
      ? error.message
      : 'QUALIFICATION_FAILED';
  console.error(code);
  process.exitCode = 1;
});
