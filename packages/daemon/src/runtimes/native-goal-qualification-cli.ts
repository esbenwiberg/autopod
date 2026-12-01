import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, fstatSync, openSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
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
import { openGoalQualificationReceipt } from './native-goal-qualification-receipt.js';
import { openGoalQualificationState } from './native-goal-qualification-state.js';

const absolutePath = z.string().refine(isAbsolute);
const settingsSchema = z
  .strictObject({
    dbPath: absolutePath,
    secretsKeyPath: absolutePath,
    receiptPath: absolutePath,
    migrationsPath: absolutePath.optional(),
    restartProof: z.boolean().default(false),
    uninterruptedProof: z
      .enum(['continuation', 'child', 'cancellation', 'single-agent'])
      .optional(),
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
  })
  .refine((value) => !(value.restartProof && value.uninterruptedProof));
const EXECUTION_MS = 4 * 60_000;
const CHECKPOINT_EXIT = 75;
type Settings = z.infer<typeof settingsSchema>;

function readAuth(config: Settings, deadline: number) {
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
}

async function runStage(
  path: string,
  config: Settings,
  stage: string,
  runId: string,
  containerId: string,
  deadline: number,
) {
  if (
    !config.restartProof ||
    !['first', 'resume'].includes(stage) ||
    !/^native-goal-qualification-[a-f0-9-]{36}$/.test(runId) ||
    !/^[a-f0-9-]{36}$/.test(containerId) ||
    !Number.isSafeInteger(deadline) ||
    deadline <= Date.now() ||
    deadline > Date.now() + EXECUTION_MS
  )
    throw new Error('QUALIFICATION_STAGE_INPUT_INVALID');
  // The account credential is never passed in argv or IPC. The stage must own
  // the exact disposable sandbox in the parent receipt and provider inventory.
  const receipt = readFileSync(config.receiptPath, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  if (
    receipt[0]?.runId !== runId ||
    receipt[0]?.parentPid !== process.ppid ||
    receipt[0]?.image !== config.image ||
    receipt[0]?.accountId !== config.providerAccountId ||
    receipt[0]?.model !== config.model ||
    !receipt.some((row) => row.stage === 'egress-confirmed' && row.containerId === containerId) ||
    receipt.some((row) => row.stage === 'sandbox-deleted' || row.stage === 'cleanup-unconfirmed')
  )
    throw new Error('QUALIFICATION_STAGE_CUSTODY_MISMATCH');
  const priorStages = receipt.filter((row) => row.stage === 'restart-child-started');
  if (
    stage === 'first'
      ? priorStages.length !== 0
      : priorStages.length !== 1 ||
        !receipt.some((row) => row.stage === 'checkpoint-persisted') ||
        !receipt.some((row) => row.stage === 'checkpoint-process-exited')
  )
    throw new Error('QUALIFICATION_STAGE_ALREADY_ATTEMPTED');
  const logger = pino({ level: 'silent' });
  const makeClient = () =>
    new AzureSandboxApiClient({ ...config.sandbox, assumeGroupExists: true }, logger);
  const client = makeClient();
  const requestLabel = managedDigestLabel(
    `sha256:${createHash('sha256').update(runId).digest('hex')}`,
  );
  const inventory = await client.listSandboxes({ requireComplete: true });
  const matches = inventory.filter(
    ({ labels }) =>
      labels.managedBy === 'autopod' &&
      labels.podId === runId &&
      labels.savedHostRequest === requestLabel,
  );
  if (matches.length !== 1 || matches[0]?.id !== containerId)
    throw new Error('QUALIFICATION_STAGE_CUSTODY_MISMATCH');
  const { record, close } = openGoalQualificationReceipt(config.receiptPath, 'append');
  try {
    record({ stage: 'restart-child-started', phase: stage, pid: process.pid });
    const manager = new SandboxContainerManager(client, logger);
    const state = openGoalQualificationState({
      stage: stage === 'first' ? 'first' : 'resume',
      dbPath: join(dirname(path), `${runId}.db`),
      migrations:
        config.migrationsPath ?? fileURLToPath(new URL('../db/migrations', import.meta.url)),
      logger,
      podId: runId,
      accountId: config.providerAccountId,
      model: config.model,
      manager,
      containerId,
      image: config.image,
      onRecoveryFailure(failure) {
        record({ stage: 'recovery-blocked', phase: failure });
      },
    });
    try {
      const evidence = await qualifyNativeGoal({
        manager,
        freshManager: () => new SandboxContainerManager(makeClient(), logger),
        containerId,
        image: config.image,
        runtimeVersion: config.runtimeVersion,
        model: config.model,
        auth: readAuth(config, deadline),
        deadline,
        recordProcess(identity) {
          record({ stage: 'process-created', containerId, identity });
        },
        recordProgress(phase, counters) {
          record({ stage: 'proof-progress', phase, ...counters });
        },
        restart:
          stage === 'first'
            ? {
                checkpoint(observation, identity): never {
                  state.checkpoint(observation, identity);
                  record({
                    stage: 'checkpoint-persisted',
                    containerId,
                    observedTokens: observation.cumulativeTokens,
                    pid: process.pid,
                  });
                  // Deliberately skip app-server cleanup, as a dead daemon would. The
                  // parent waits for this process to exit before booting the replacement.
                  process.exit(CHECKPOINT_EXIT);
                },
              }
            : {
                recover: state.recover,
                attachProcess: state.attachProcess,
                observe: state.observe,
                settle: state.settle,
              },
      });
      if (
        stage !== 'resume' ||
        !('ledgerTokens' in evidence) ||
        evidence.ledgerTokens === undefined
      )
        throw new Error('QUALIFICATION_LEDGER_USAGE_MISMATCH');
      record({ stage: 'restart-proof', evidence });
    } finally {
      state.close();
    }
  } finally {
    close();
  }
}

function invokeStage(
  path: string,
  stage: string,
  runId: string,
  containerId: string,
  deadline: number,
) {
  return new Promise<number | null>((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [fileURLToPath(import.meta.url), path, stage, runId, containerId, String(deadline)],
      { stdio: 'inherit' },
    );
    // Leave enough time for supervised backend stop and parent-owned sandbox cleanup.
    const timeout = setTimeout(
      () => child.kill('SIGKILL'),
      Math.max(1000, deadline - Date.now() + 15_000),
    );
    child.once('error', (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.once('exit', (code) => {
      clearTimeout(timeout);
      resolve(code);
    });
  });
}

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
  if (!path || !isAbsolute(path) || process.env.POD_ID)
    throw new Error('QUALIFICATION_HOST_OPERATOR_CONFIG_REQUIRED');
  const config = readPrivateConfig(path);
  if (process.argv.length === 7) {
    const [, , , stage, runId, containerId, deadline] = process.argv;
    if (!stage || !runId || !containerId || !deadline)
      throw new Error('QUALIFICATION_STAGE_INPUT_INVALID');
    await runStage(path, config, stage, runId, containerId, Number(deadline));
    return;
  }
  if (process.argv.length !== 3) throw new Error('QUALIFICATION_HOST_OPERATOR_CONFIG_REQUIRED');
  const { record, close } = openGoalQualificationReceipt(config.receiptPath, 'create');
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
      parentPid: process.pid,
      runId,
      image: config.image,
      accountId: config.providerAccountId,
      model: config.model,
      sandboxGroup: config.sandbox.sandboxGroup,
    });
    // Fail before allocating if the account is unavailable or about to expire.
    readAuth(config, Date.now() + EXECUTION_MS);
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
    if (config.restartProof) {
      const first = await invokeStage(path, 'first', runId, created, deadline);
      if (first !== CHECKPOINT_EXIT) throw new Error('QUALIFICATION_CHECKPOINT_STAGE_FAILED');
      record({ stage: 'checkpoint-process-exited', containerId });
      if ((await invokeStage(path, 'resume', runId, created, deadline)) !== 0)
        throw new Error('QUALIFICATION_RESUME_STAGE_FAILED');
    } else {
      const evidence = await qualifyNativeGoal({
        manager,
        freshManager,
        uninterrupted: config.uninterruptedProof,
        containerId: created,
        image: config.image,
        runtimeVersion: config.runtimeVersion,
        model: config.model,
        auth: readAuth(config, deadline),
        deadline,
        recordProcess(identity) {
          record({ stage: 'process-created', containerId: created, identity });
        },
        recordProgress(phase, counters) {
          record({ stage: 'proof-progress', phase, ...counters });
        },
      });
      record({
        stage: config.uninterruptedProof ? 'uninterrupted-proof' : 'protocol-proof',
        evidence,
      });
    }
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
    close();
  }
  if (originalFailure) throw originalFailure.error;
  console.log('Native Goal qualification receipt recorded; no acceptance state was changed.');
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
