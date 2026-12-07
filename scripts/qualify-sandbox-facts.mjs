#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  API_VERSION,
  sha256,
  validateTarget,
  verifyOwner,
} from './lib/native-sandbox-qualification.mjs';
import {
  buildAdapter,
  cleanupOwned,
  connection,
  json,
  preflight,
  runSupervised,
  saveJson,
  verifyAzureTarget,
} from './qualify-native-sandbox.mjs';

const here = fileURLToPath(import.meta.url);
const root = resolve(dirname(here), '..');
const baseline = 'd0695d71a';
const runPattern = /^facts-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const privateRoot = '/run/autopod-goal-exec-([a-f0-9-]{36})';
const launchPattern = new RegExp(` python3 -I ${privateRoot}/supervisor\\.py --detach$`);
const readPattern = new RegExp(` ${privateRoot}/state\\.json$`);
export const fixtureBytes = Buffer.from([0, 0xff, 0x80, 0x0d, 0x0a, 0x61, 0x0a]);

const failureCodes = new Set([
  'ERR_ASSERTION',
  'AZURE_AUTH',
  'AZURE_SANDBOX_TIMEOUT',
  'EXEC_OUTPUT_BOUND_UNSUPPORTED',
  'EXEC_OUTPUT_BOUND_INVALID',
  'EXEC_NOT_DISPATCHED',
  'EXEC_EXIT_UNVERIFIED',
  'EXEC_INTERRUPTED',
]);

const failureReasons = new Set([
  'ambiguous-or-stale-cache',
  'dedicated-group-must-be-empty',
  'dedicated-group-tag-missing',
  'group-id-mismatch',
  'group-not-ready',
  'group-region-mismatch',
  'image-pull-identity-missing',
  'subscription-disabled',
  'subscription-mismatch',
  'unresolved-create-outcome',
  'terminal-receipt-not-observed',
]);

function failureEvidence(error) {
  const { code, execution, transport } = error ?? {};
  const httpStatus = transport?.responseStatus;
  return {
    code: failureCodes.has(code) ? code : 'operation-failed',
    ...(code === 'ERR_ASSERTION' && failureReasons.has(error.message) && { reason: error.message }),
    ...(Number.isInteger(httpStatus) && httpStatus >= 100 && httpStatus <= 599 && { httpStatus }),
    ...(['timeout', 'cancelled'].includes(execution?.cause) && { cause: execution.cause }),
    ...(['confirmed', 'unverified'].includes(execution?.cleanup) && {
      termination: execution.cleanup,
    }),
  };
}

export function selectTarget(input) {
  const keys = [
    'subscriptionId',
    'resourceGroup',
    'location',
    'sandboxGroup',
    'readyDiskImageId',
    'image',
    'imagePullIdentityResourceId',
  ];
  assert.equal(input.confirm, 'dedicated-empty-facts-sandbox-group');
  assert.deepEqual(Object.keys(input).sort(), [...keys, 'confirm'].sort());
  return validateTarget(Object.fromEntries(keys.map((key) => [key, input[key]])));
}

// Wrap the bounded, ownership-checked fetch. Drop only the selected successful
// detach response, after it has come back from the real transport. All reads,
// staging, stop requests and provider failures keep their original behavior.
export function observeTransport(fetch, current, save) {
  return async (url, init) => {
    if (init?.method !== 'POST' || !new URL(url).pathname.endsWith('/executeShellCommand'))
      return fetch(url, init);
    const { command, user } = JSON.parse(init.body);
    const launch = launchPattern.exec(command);
    const probe = current();
    if (launch) {
      assert.equal(user, 'root');
      assert(probe, 'launch-outside-probe');
      if (probe.launchCount !== 0) {
        probe.replayBlocked = true;
        save();
        throw new Error('unexpected-second-launch');
      }
      probe.launchCount++;
      probe.execId = launch[1];
      save();
      const response = await fetch(url, init);
      probe.launchHttpStatus = response.status;
      save();
      if (probe.dropAck && response.ok) {
        const ack = await response
          .clone()
          .json()
          .catch(() => null);
        const exit = ack?.exitCode ?? ack?.exit_code;
        if (exit === 0 && (ack.exitCode ?? 0) === 0 && (ack.exit_code ?? 0) === 0) {
          await response.body?.cancel();
          probe.ackDropped = true;
          save();
          throw new Error('qualification-client-dropped-launch-ack');
        }
      }
      return response;
    }
    const response = await fetch(url, init);
    if (probe && command.includes('os.mkdir(root,0o700)')) {
      probe.stageHttpStatus = response.status;
      save();
    }
    if (probe?.execId && readPattern.exec(command)?.[1] === probe.execId) {
      probe.readHttpStatus = response.status;
      if (!response.ok) {
        probe.receiptObservation = 'read-refused';
        save();
        return response;
      }
      // Capture only the fingerprint. The shipped adapter validates identity,
      // terminal status, started-child evidence and exact bounded output.
      const body = await response
        .clone()
        .json()
        .catch(() => null);
      const raw = body?.stdout ?? body?.output;
      const state = parseReceipt(raw);
      if (typeof raw !== 'string') probe.receiptObservation = 'invalid-rpc-output';
      else if (raw.trim() === 'null') probe.receiptObservation = 'absent';
      else if (state?.execId !== probe.execId) probe.receiptObservation = 'invalid-or-mismatched';
      else probe.receiptObservation = state.observedExit === true ? 'terminal' : 'nonterminal';
      if (
        state?.execId === probe.execId &&
        state.observedExit === true &&
        state.childStarted === true
      ) {
        probe.terminalReceiptSha256 = sha256(raw);
      }
      save();
    }
    return response;
  };
}

function parseReceipt(raw) {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export async function checkArtifact(manager, id, path, probe, assertCurrent) {
  try {
    const proof = await manager.observeFactsArtifact(id, path, assertCurrent);
    probe.result = proof.kind === 'present' ? { kind: 'present', hash: proof.hash } : proof;
  } catch (error) {
    if (
      error?.code === 'EXEC_NOT_DISPATCHED' &&
      error.nonDispatch?.boundary === 'wrapper-staging'
    ) {
      probe.result = { kind: 'unavailable', nonDispatch: { boundary: 'wrapper-staging' } };
      return;
    }
    if (!['EXEC_EXIT_UNVERIFIED', 'EXEC_INTERRUPTED'].includes(error?.code)) throw error;
    probe.result = { kind: 'unknown' };
    probe.interruption = failureEvidence(error);
  }
}

const fixtures = `import os,sys
os.umask(0o022)
os.fchdir(os.open('/workspace',os.O_DIRECTORY|os.O_NOFOLLOW))
os.mkdir(sys.argv[1])
os.chdir(sys.argv[1])
with open('present','xb') as f:f.write(bytes.fromhex(sys.argv[2]))
os.symlink('present','unavailable')
with os.fdopen(os.open('private',os.O_CREAT|os.O_EXCL|os.O_WRONLY,0o600),'wb') as f:
    assert os.fstat(f.fileno()).st_uid==0
    f.write(bytes.fromhex(sys.argv[2]))
`;

async function qualify(receipt, ctx, setCurrent) {
  const { client, manager, get, save } = ctx;
  const { target, runId } = receipt;
  receipt.stage = 'target-preflight';
  save();
  await preflight(receipt, get, save, true);
  receipt.stage = 'sandbox-create-and-verify';
  save();
  const id = await manager.spawn({
    podId: runId,
    image: target.image,
    env: {},
    volumes: [],
    networkPolicyMode: 'deny-all',
  });
  assert.equal(id, receipt.acceptedId);
  const { status, body } = await get(`/sandboxes/${id}`);
  assert.equal(status, 200);
  assert.equal(body.id, id);
  verifyOwner(body, runId, receipt.initialIds);
  assert.equal(body.state, 'Running');
  assert.equal(body.sourcesRef?.diskImage?.id, target.readyDiskImageId);
  assert.equal(await client.getImageDigest(id), target.image.split('@')[1]);
  assert.equal(body.egressPolicy?.defaultAction, 'Deny');
  assert.equal(body.egressPolicy?.hostRules?.length ?? 0, 0);
  assert.equal(body.egressPolicy?.rules?.length ?? 0, 0);
  receipt.stage = 'fixture-setup';
  save();
  const setup = await client.exec(
    id,
    ['/usr/bin/python3', '-I', '-c', fixtures, runId, fixtureBytes.toString('hex')],
    {
      user: 'root',
      cwd: '/',
      timeoutMs: 5000,
      maxOutputBytes: 512,
      singleAttempt: true,
      rejectRedirect: true,
    },
  );
  receipt.fixtureExitCode = setup.exitCode;
  save();
  assert.equal(setup.exitCode, 0);

  const cases = [
    ['present', { kind: 'present', hash: sha256(fixtureBytes) }],
    ['missing', { kind: 'missing' }],
    ['unavailable', { kind: 'unavailable' }],
    ['private', { kind: 'unavailable' }],
  ];
  for (const [name, expected] of cases) {
    receipt.stage = name;
    const probe = { name, launchCount: 0, dropAck: name === 'present', expected };
    receipt.probes.push(probe);
    setCurrent(probe);
    save();
    try {
      await checkArtifact(manager, id, `${runId}/${name}`, probe, () => {
        assert.equal(receipt.acceptedId, id);
      });
    } finally {
      setCurrent(undefined);
      save();
    }
    assert.deepEqual(probe.result, expected);
    assert.equal(probe.launchCount, 1);
    assert(!probe.replayBlocked);
    assert(probe.terminalReceiptSha256, 'terminal-receipt-not-observed');
    if (probe.dropAck) assert.equal(probe.ackDropped, true);
  }
  receipt.stage = 'complete';
  receipt.workPassed = true;
}

function paths(runId) {
  assert.match(runId, runPattern);
  return {
    evidence: join(root, '.autopod-data/qualification/facts', runId),
    bundleDir: join(root, 'packages/daemon/.turbo/facts', runId),
  };
}

async function child(mode, receiptPath, bundle) {
  const receipt = json(receiptPath);
  const { evidence, bundleDir } = paths(receipt.runId);
  assert.equal(receiptPath, join(evidence, 'receipt.json'));
  assert.equal(bundle, join(bundleDir, 'adapter.cjs'));
  assert.equal(sha256(readFileSync(bundle)), receipt.build.bundleSha256);
  const cleanup = mode === '--cleanup';
  let probe;
  let ctx;
  try {
    if (cleanup && receipt.createAttempted) verifyAzureTarget(receipt.target, true);
    ctx = await connection(receipt, receiptPath, bundle, cleanup, (guardedFetch) =>
      observeTransport(
        guardedFetch,
        () => probe,
        () => saveJson(receiptPath, receipt),
      ),
    );
    if (cleanup) await cleanupOwned(receipt, ctx);
    else {
      assert(!receipt.createAttempted && receipt.probes.length === 0, 'already-attempted');
      await qualify(receipt, ctx, (value) => {
        probe = value;
      });
    }
  } catch (error) {
    receipt[cleanup ? 'cleanupFailure' : 'workFailure'] = failureEvidence(error);
    process.exitCode = 1;
  } finally {
    ctx?.guard.close();
    ctx?.close();
    saveJson(receiptPath, receipt);
  }
}

async function main(selection) {
  const target = selectTarget(json(resolve(selection)));
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  assert.equal(Number(process.versions.node.split('.')[0]), 22, 'use-node22');
  assert.equal(git('status', '--porcelain'), '', 'commit-before-live');
  git('merge-base', '--is-ancestor', baseline, 'HEAD');
  const runId = `facts-${randomUUID()}`;
  const { evidence, bundleDir } = paths(runId);
  const receiptPath = join(evidence, 'receipt.json');
  const abort = new AbortController();
  const stop = () => abort.abort();
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  mkdirSync(dirname(evidence), { recursive: true, mode: 0o700 });
  mkdirSync(evidence, { mode: 0o700 });
  mkdirSync(bundleDir, { recursive: true, mode: 0o700 });
  try {
    const build = await buildAdapter(bundleDir);
    saveJson(receiptPath, {
      runId,
      target,
      build,
      backend: 'azure-container-apps-sandboxes',
      apiVersion: API_VERSION,
      sourceSha: git('rev-parse', 'HEAD'),
      harnessSha256: sha256(readFileSync(here)),
      lockfileSha256: sha256(readFileSync(join(root, 'pnpm-lock.yaml'))),
      nodeVersion: process.version,
      initialIds: [],
      probes: [],
      startedAt: Date.now(),
    });
    console.log(JSON.stringify({ runId, receiptPath }));
    const processes = await runSupervised({
      file: here,
      receiptPath,
      bundle: build.outfile,
      signal: abort.signal,
    });
    const result = json(receiptPath);
    result.processes = processes;
    result.finishedAt = Date.now();
    result.passed =
      result.workPassed === true &&
      result.cleanup?.deletion404 === true &&
      result.cleanup?.unrelatedAndCachePreserved === true &&
      !result.guardFailures?.length &&
      processes.work.code === 0 &&
      processes.cleanup.code === 0;
    saveJson(receiptPath, result);
    console.log(
      JSON.stringify({
        runId,
        passed: result.passed,
        ...(result.passed
          ? {}
          : {
              stage: result.stage ?? 'setup',
              fixtureExitCode: result.fixtureExitCode,
              workFailure: result.workFailure,
              cleanupFailure: result.cleanupFailure,
              lastProbe: result.probes.at(-1),
              processes,
            }),
      }),
    );
    if (!result.passed) process.exitCode = 1;
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    rmSync(bundleDir, { recursive: true, force: true });
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const args = process.argv.slice(2);
  try {
    if (args.length === 2 && args[0] === '--live') await main(args[1]);
    else if (args.length === 3 && ['--work', '--cleanup'].includes(args[0])) await child(...args);
    else {
      console.error(
        'Usage: node scripts/qualify-sandbox-facts.mjs --live /private/selected-target.json',
      );
      process.exitCode = 2;
    }
  } catch {
    console.error(
      'Azure Facts qualification incomplete. See the private receipt if one was created.',
    );
    process.exitCode = 1;
  }
}
