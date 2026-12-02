import { randomUUID } from 'node:crypto';
import {
  AutopodError,
  type EffectiveLaunchConfig,
  type JwtPayload,
  type Pod,
} from '@autopod/shared';
import type Database from 'better-sqlite3';
import { configurationDigest } from '../configuration/launch-resolver.js';
import type { LaunchSnapshotRepository } from '../configuration/launch-snapshot.js';
import type { InputBundleStore } from '../inputs/input-bundle-store.js';
import {
  assertInertPaths,
  objectId,
  RECOVERY_BYTES,
  RECOVERY_FILE_BYTES,
  type RecoveryFile,
  type RecoverySource,
  RecoveryTreeLimit,
  readRecoverableTree,
  recoveryHash,
} from '../worktrees/recoverable-tree.js';
import { createIndependentRecoveryLaunch, launchBlocked } from './independent-recovery-launch.js';
import type { PodRepository } from './pod-repository.js';
import type { GitWorktreeIdentity, PhysicalIdentity } from './retained-allocation-inventory.js';
import { isOrdinaryRetainedContinuation } from './retained-checkpoint-repository.js';
import { readSavedCheckpointCapture } from './saved-checkpoint-capture.js';

const MAX_RECEIPTS = 8;
const TTL_MS = 15 * 60_000;
const INSPECTION_MS = 25_000;
const denied = () =>
  new AutopodError(
    'An original human owner with current repository read and an explicit recovery export grant is required. No source was read.',
    'RECOVERY_EXPORT_DENIED',
    403,
  );
const stale = () =>
  new AutopodError(
    'The selected recovery record changed. Refresh and select again.',
    'RECOVERY_SELECTION_STALE',
    409,
  );
const unavailable = () =>
  new AutopodError(
    'This recovery selection is unavailable or expired. Refresh and select again.',
    'RECOVERY_EXPORT_UNAVAILABLE',
    409,
  );
const blocked = () =>
  new AutopodError(
    'Export policy did not pass for every selected byte. Nothing was released.',
    'RECOVERY_CONTENT_POLICY',
    409,
  );

export interface RecoveryExportSubject {
  principal: JwtPayload;
  podId: string;
  taskId: string;
  repositoryId: string;
  repository: string;
}

/** Daemon composition only. An app role, shared read or daemon Git credential is not this grant. */
export interface RecoveryExportPolicy {
  /** All adapters must honor cancellation; this API never retries a timed-out policy call. */
  authorize(
    subject: RecoveryExportSubject,
    signal: AbortSignal,
  ): Promise<{
    originalHumanOwner: boolean;
    currentRepositoryRead: boolean;
    explicitExport: boolean;
  }>;
  authorizeInput?(
    subject: RecoveryExportSubject,
    input: { bundleId: string; path: string; sha256: string },
    signal: AbortSignal,
  ): Promise<boolean>;
  /** Inspect exactly the bytes to be released, including packet bytes. Incomplete/unknown MUST refuse. */
  scan(
    subject: RecoveryExportSubject,
    files: readonly { path: string; bytes: Buffer }[],
    signal: AbortSignal,
  ): Promise<'passed' | 'blocked' | 'incomplete'>;
}

type SourceKind = 'retained-selection' | 'retained-prepared' | 'checkpoint' | 'brief';
interface Candidate {
  id: string;
  kind: SourceKind;
  digest: string;
  source?: RecoverySource;
  head: string | null;
  tree: string | null;
  comparisonBase: string | null;
  pinnedBase: string | null;
  savedAt: string | null;
  generation: number;
  cycle: number | null;
  ownerRequest: string | null;
  blocker: string | null;
}
interface RecoveryContext {
  pod: Pod;
  config: EffectiveLaunchConfig;
  subject: RecoveryExportSubject;
  executionId: string;
  identity: string;
}
interface ExportFile {
  path: string;
  mode: RecoveryFile['mode'];
  size: number;
  sha256: string;
  base64: string;
}
interface PreparedExport {
  version: 1;
  id: string;
  podId: string;
  expectedDigest: string;
  manifestHash: string;
  expiresAt: string;
}
interface Sealed {
  receipt: PreparedExport;
  identity: string;
  requestId: string;
  decision: string;
  expires: number;
  manifest: string;
  files: ExportFile[];
  attachmentGrants: Array<{ bundleId: string; path: string; sha256: string }>;
}

async function bounded<T>(run: (signal: AbortSignal) => Promise<T>, until: number): Promise<T> {
  const secondsLeft = until - Date.now();
  if (secondsLeft <= 0) throw unavailable();
  const control = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  try {
    const limit = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(unavailable());
        control.abort();
      }, secondsLeft);
    });
    return await Promise.race([limit, run(control.signal)]);
  } finally {
    clearTimeout(timer);
  }
}
function releaseFile(file: RecoveryFile): ExportFile {
  return {
    path: file.path,
    mode: file.mode,
    size: file.bytes.length,
    sha256: recoveryHash(file.bytes),
    base64: file.bytes.toString('base64'),
  };
}

/** Independent of the original's worker, validation, cleanup and linked-recovery controls. */
export function createRecoverableWork(deps: {
  db: Database.Database;
  pods: Pick<
    PodRepository,
    'getOrThrow' | 'retainedCheckpoints' | 'retainedCoding' | 'completionJournal'
  >;
  snapshots: Pick<LaunchSnapshotRepository, 'getOriginal'>;
  inputs?: Pick<InputBundleStore, 'assert' | 'read'>;
  roots: readonly string[];
  policy?: RecoveryExportPolicy;
  independentLaunch?: Omit<
    Parameters<typeof createIndependentRecoveryLaunch>[0],
    'db' | 'select' | 'roots'
  >;
}) {
  const { policy } = deps;
  const sealed = new Map<string, Sealed>();
  let busy = false;
  let expiry: NodeJS.Timeout | undefined;
  function prune() {
    clearTimeout(expiry);
    for (const [id, record] of sealed) if (record.expires <= Date.now()) sealed.delete(id);
    if (sealed.size) {
      expiry = setTimeout(
        prune,
        Math.max(1, Math.min(...[...sealed.values()].map((r) => r.expires)) - Date.now()),
      );
      expiry.unref();
    }
  }
  // One bounded operation per daemon. Fail busy; never queue reads or accumulate scans.
  async function exclusive<T>(fn: () => Promise<T>): Promise<T> {
    if (busy)
      throw new AutopodError(
        'Another recovery read is in progress. Try again shortly.',
        'RECOVERY_BUSY',
        409,
      );
    busy = true;
    try {
      return await fn();
    } finally {
      busy = false;
    }
  }
  function readContext(podId: string, principal: JwtPayload): RecoveryContext {
    if (
      !policy ||
      principal.operatorPrincipal !== 'delegated-user' ||
      !principal.oid?.trim() ||
      !principal.iss?.trim() ||
      typeof principal.aud !== 'string' ||
      !principal.aud.trim() ||
      !principal.roles.some((r) => r === 'operator' || r === 'admin')
    )
      throw denied();
    let pod: Pod;
    try {
      pod = deps.pods.getOrThrow(podId);
    } catch {
      throw denied();
    }
    if (pod.userId !== principal.oid) throw denied();
    let config: EffectiveLaunchConfig | null;
    try {
      config = deps.snapshots.getOriginal(podId);
    } catch {
      throw denied();
    }
    const member = deps.db
      .prepare(`SELECT t.task_id AS taskId,t.execution_id AS executionId
      FROM task_executions t JOIN logical_tasks l ON l.id=t.task_id
      WHERE t.pod_id=? AND t.parent_pod_id IS NULL AND l.root_pod_id=t.pod_id`)
      .get(podId) as { taskId: string; executionId: string } | undefined;
    if (
      !config?.repository ||
      !member ||
      config.origin ||
      config.derivation ||
      config.intent !== 'task' ||
      config.work.analysis ||
      config.work.intentionalRerun ||
      pod.linkedPodId ||
      pod.options.agentMode !== 'auto' ||
      !['pr', 'branch'].includes(config.workflow.output)
    )
      throw denied();
    let remote: URL;
    try {
      remote = new URL(config.repository.config.remote);
    } catch {
      throw denied();
    }
    if (
      remote.protocol !== 'https:' ||
      remote.username ||
      remote.password ||
      remote.search ||
      remote.hash
    )
      throw denied();
    const subject = {
      principal,
      podId,
      taskId: member.taskId,
      repositoryId: config.repository.id,
      repository: remote.href,
    };
    const identity = configurationDigest([
      principal.oid,
      principal.iss,
      principal.aud,
      podId,
      member,
      config.digest,
    ]);
    return { pod, config, subject, executionId: member.executionId, identity };
  }
  async function authorized(podId: string, principal: JwtPayload, until: number) {
    if (!policy) throw denied();
    const ctx = readContext(podId, principal);
    const grant = await bounded((signal) => policy.authorize(ctx.subject, signal), until).catch(
      () => null,
    );
    if (
      grant?.originalHumanOwner !== true ||
      grant.currentRepositoryRead !== true ||
      grant.explicitExport !== true
    )
      throw denied();
    if (ctx.identity !== readContext(podId, principal).identity) throw stale();
    return ctx;
  }
  function candidates(ctx: RecoveryContext): Candidate[] {
    const { pod, config } = ctx;
    const result: Candidate[] = [];
    const add = (input: Omit<Candidate, 'digest'>, evidence: unknown) => {
      result.push({
        ...input,
        digest: configurationDigest([
          ctx.identity,
          pod.lifecycleGeneration,
          pod.finalization?.cycle ?? null,
          pod.launchConfigDigest,
          pod.status,
          pod.startCommitSha,
          pod.branch,
          pod.baseBranch,
          evidence,
          input,
        ]),
      });
    };
    const record = deps.pods.retainedCheckpoints?.latest(pod.id);
    if (
      record &&
      record.taskId === ctx.subject.taskId &&
      record.binding.repository === config.repository?.config.remote &&
      record.binding.branch === pod.branch
    ) {
      const p = record.prepared;
      if (p) {
        const owned = deps.db
          .prepare(`SELECT f.evidence FROM retained_allocation_attempts a
          JOIN retained_allocation_facts f ON f.attempt_id=a.id AND f.kind='owned'
          WHERE a.pod_id=? AND a.task_id=? AND a.execution_id=? AND a.generation=? AND a.recovery_id=? AND a.role='prepared-source' LIMIT 2`)
          .all(pod.id, ctx.subject.taskId, ctx.executionId, record.generation, record.id) as {
          evidence: string;
        }[];
        let store: PhysicalIdentity | undefined;
        const [ownership] = owned;
        if (ownership && owned.length === 1) {
          const parsed = JSON.parse(ownership.evidence) as {
            privateRoot: PhysicalIdentity;
            privateGit: GitWorktreeIdentity;
            sourceReference: GitWorktreeIdentity;
          };
          if (
            parsed.privateGit?.commonStoreOwnership === 'private-prepared' &&
            parsed.privateGit.commonStore?.path === p.bare &&
            parsed.privateRoot?.realpath === parsed.privateRoot?.path &&
            parsed.privateGit.commonStore.realpath ===
              `${parsed.privateRoot.realpath}/repository.git` &&
            parsed.sourceReference?.commonStore?.realpath &&
            parsed.sourceReference.commonStore.realpath !== p.bare
          )
            store = parsed.privateGit.commonStore;
        }
        const selectedTime = deps.db
          .prepare('SELECT created_at AS at FROM retained_continuation_sources WHERE recovery_id=?')
          .get(record.id) as { at: string } | undefined;
        const preparedTime = deps.db
          .prepare(
            "SELECT created_at AS at FROM retained_checkpoint_recovery_events WHERE recovery_id=? AND kind='prepared'",
          )
          .get(record.id) as { at: string } | undefined;
        const ordinary =
          isOrdinaryRetainedContinuation(record) && !deps.pods.retainedCoding?.get(record.id);
        const selections = record.selected
          ? ([
              {
                id: 'retained-selection',
                head: record.selected.head,
                tree: record.selected.tree,
                base: p.baseCommitSha,
                savedAt: selectedTime?.at ?? null,
                ancestors: [p.head],
              },
            ] as const)
          : [];
        for (const candidate of [
          ...selections,
          {
            id: 'retained-prepared',
            head: p.head,
            tree: p.tree,
            base: pod.startCommitSha,
            savedAt: preparedTime?.at ?? null,
            ancestors: [],
          } as const,
        ]) {
          const source =
            store &&
            candidate.base &&
            ordinary &&
            record.generation <= pod.lifecycleGeneration &&
            record.binding.head === p.head
              ? {
                  physical: store,
                  head: candidate.head,
                  tree: candidate.tree,
                  base: candidate.base,
                  ancestors: [...candidate.ancestors],
                }
              : undefined;
          add(
            {
              id: `${candidate.id}-${record.id}`,
              kind: candidate.id,
              source,
              head: candidate.head,
              tree: candidate.tree,
              comparisonBase: candidate.base ?? null,
              pinnedBase: p.baseCommitSha ?? null,
              savedAt: candidate.savedAt,
              generation: record.generation,
              cycle: record.binding.cycle,
              ownerRequest: record.id,
              blocker: source
                ? null
                : 'Independent retained Git storage, pinned base or ordinary lineage is not proven.',
            },
            [record.id, record.binding, record.selected, p, owned],
          );
        }
      }
    }
    const checkpoints = deps.db
      .prepare(
        'SELECT sequence FROM workspace_checkpoints WHERE pod_id=? ORDER BY sequence DESC LIMIT 4',
      )
      .all(pod.id) as { sequence: number }[];
    for (const { sequence } of checkpoints) {
      const capture = readSavedCheckpointCapture(deps.db, pod.id, sequence);
      const source =
        capture?.recoveryObjectStore &&
        capture.taskId === ctx.subject.taskId &&
        capture.executionId === ctx.executionId &&
        capture.launchDigest === config.digest &&
        capture.generation <= pod.lifecycleGeneration &&
        capture.base === pod.startCommitSha &&
        capture.branch === pod.branch &&
        capture.objectStore === capture.recoveryObjectStore.path &&
        capture.ref === `refs/autopod-quarantine/${pod.id}/${sequence}-committed`
          ? {
              physical: capture.recoveryObjectStore,
              head: capture.head,
              tree: capture.tree,
              base: capture.base,
              ref: capture.ref,
              ancestors: [],
            }
          : undefined;
      add(
        {
          id: `checkpoint-${sequence}`,
          kind: 'checkpoint',
          source,
          head: capture?.head ?? null,
          tree: capture?.tree ?? null,
          comparisonBase: capture?.base ?? null,
          pinnedBase: null,
          savedAt: capture?.recordedAt ?? null,
          generation: capture?.generation ?? pod.lifecycleGeneration,
          cycle: capture?.cycle ?? null,
          ownerRequest: null,
          blocker: source
            ? null
            : 'Checkpoint lacks a matching producer and physical object-store receipt.',
        },
        capture ?? sequence,
      );
    }
    add(
      {
        id: 'brief',
        kind: 'brief',
        head: null,
        tree: null,
        comparisonBase: null,
        pinnedBase: null,
        savedAt: null,
        generation: pod.lifecycleGeneration,
        cycle: pod.finalization?.cycle ?? null,
        ownerRequest: null,
        blocker: null,
      },
      ['brief', config.digest],
    );
    const observed = configurationDigest(result.map((c) => c.digest));
    return result.map((c) => ({ ...c, digest: configurationDigest([c.digest, observed]) }));
  }
  function metadata(c: Candidate) {
    const { source: _, ...meta } = c;
    return {
      ...meta,
      head: meta.head && objectId.test(meta.head) ? meta.head : null,
      tree: meta.tree && objectId.test(meta.tree) ? meta.tree : null,
      comparisonBase:
        meta.comparisonBase && objectId.test(meta.comparisonBase) ? meta.comparisonBase : null,
      pinnedBase: meta.pinnedBase && objectId.test(meta.pinnedBase) ? meta.pinnedBase : null,
    };
  }
  async function requireContentPass(
    ctx: RecoveryContext,
    files: readonly { path: string; bytes: Buffer }[],
    until: number,
  ) {
    if (
      !policy ||
      (await bounded((signal) => policy.scan(ctx.subject, files, signal), until).catch(
        () => 'incomplete',
      )) !== 'passed'
    )
      throw blocked();
  }
  const launch =
    deps.independentLaunch &&
    policy &&
    createIndependentRecoveryLaunch({
      ...deps.independentLaunch,
      db: deps.db,
      roots: deps.roots,
      select: (podId, principal, draft, until) =>
        exclusive(async () => {
          const ctx = await authorized(podId, principal, until);
          if (deps.pods.completionJournal?.hasImplementationHold(podId))
            throw launchBlocked(
              'Saved work has an implementation hold. This recovery carries the original brief and contract and cannot bind a distinct scope.',
              'IMPLEMENTATION_HELD',
            );
          const choice = candidates(ctx).find(
            (c) => c.id === draft.candidateId && c.digest === draft.expectedDigest,
          );
          if (!choice || (choice.kind === 'brief') !== (draft.mode === 'brief')) throw stale();
          if (choice.blocker) throw launchBlocked(choice.blocker);
          const { config, pod: original } = ctx;
          if (
            original.launchConfigDigest !== config.digest ||
            configurationDigest(original.contract ?? null) !==
              configurationDigest(config.work.contract ?? null)
          )
            throw launchBlocked(
              'The original task’s current contract differs from the frozen brief. No held fact can be dropped.',
              'INDEPENDENT_LAUNCH_INPUTS',
            );
          if (
            config.references.length ||
            config.work.specFiles?.length ||
            config.work.handoffInstructions
          )
            throw launchBlocked(
              'Required external references or source-writing spec files need independent reattachment. Nothing was silently dropped.',
              'INDEPENDENT_LAUNCH_INPUTS',
            );
          const packet = Buffer.from(
            JSON.stringify({
              task: config.task,
              scope: draft.scope,
              contract: config.work.contract ?? null,
              specContextFiles: config.work.specContextFiles ?? [],
            }),
          );
          const files: Array<{ path: string; bytes: Buffer }> = [
            { path: 'brief.json', bytes: packet },
          ];
          const bundle = config.work.inputBundle;
          if (bundle) {
            let total = packet.length;
            try {
              if (!deps.inputs) throw unavailable();
              deps.inputs.assert(bundle, principal.oid);
              for (const [index, file] of bundle.files.entries()) {
                const ref = { bundleId: bundle.id, path: file.path, sha256: file.sha256 };
                if (
                  !(await bounded(
                    (signal) =>
                      policy.authorizeInput?.(ctx.subject, ref, signal) ?? Promise.resolve(false),
                    until,
                  ))
                )
                  throw denied();
                const bytes = deps.inputs.read(bundle.id, principal.oid, index);
                total += bytes?.length ?? 0;
                if (
                  !bytes ||
                  bytes.length !== file.byteLength ||
                  recoveryHash(bytes) !== file.sha256 ||
                  total > RECOVERY_BYTES
                )
                  throw unavailable();
                files.push({ path: `inputs/${file.path}`, bytes });
              }
              assertInertPaths(files.map((file) => file.path));
            } catch {
              throw launchBlocked(
                'A required sealed attachment or its reuse grant is missing or exceeds the supported bounds. No new task was admitted.',
                'INDEPENDENT_LAUNCH_INPUTS',
              );
            }
          }
          if (choice.source) {
            const snapshot = await readRecoverableTree(choice.source, deps.roots, until).catch(
              (error: unknown) => {
                throw launchBlocked(
                  error instanceof RecoveryTreeLimit
                    ? error.message
                    : 'The selected code is unavailable or not independently provable. No other source was selected.',
                );
              },
            );
            if (
              snapshot.files.reduce((sum, file) => sum + file.bytes.length, 0) +
                files.reduce((sum, file) => sum + file.bytes.length, 0) >
              RECOVERY_BYTES
            )
              throw launchBlocked('The selected source and inputs exceed the recovery byte bound.');
            files.push(
              ...snapshot.files.map((file) => ({ path: `source/${file.path}`, bytes: file.bytes })),
            );
          }
          await requireContentPass(
            ctx,
            files.map(({ path, bytes }) => ({ path, bytes: Buffer.from(bytes) })),
            until,
          );
          const assertCurrent = () => {
            const fresh = readContext(podId, principal);
            if (!candidates(fresh).some((c) => c.id === choice.id && c.digest === choice.digest))
              throw stale();
            if (bundle) deps.inputs?.assert(bundle, principal.oid);
          };
          assertCurrent();
          return {
            subject: ctx.subject,
            original: config,
            generation: ctx.pod.lifecycleGeneration,
            candidate: choice,
            packetHash: recoveryHash(packet),
            assertCurrent,
          };
        }),
    });
  return {
    launch,
    discover(podId: string, principal: JwtPayload) {
      return exclusive(async () => {
        const until = Date.now() + INSPECTION_MS;
        const ctx = await authorized(podId, principal, until);
        const choices = candidates(ctx);
        const summaries = [];
        for (const c of choices) {
          const meta = metadata(c);
          let treeLimit: string | null = null;
          const evidence =
            c.source &&
            (await readRecoverableTree(c.source, deps.roots, until).catch((error: unknown) => {
              if (error instanceof RecoveryTreeLimit) treeLimit = error.message;
              return null;
            }));
          summaries.push({
            ...meta,
            changedCount: evidence ? evidence.changes.length : null,
            blocker:
              meta.blocker ??
              treeLimit ??
              (c.source && !evidence
                ? 'Saved objects, ancestry or inert-tree bounds could not be verified.'
                : null),
          });
        }
        const fresh = await authorized(podId, principal, until);
        if (configurationDigest(candidates(fresh)) !== configurationDigest(choices)) throw stale();
        const owner = deps.pods.retainedCheckpoints?.latest(podId);
        return {
          version: 1,
          podId,
          generation: fresh.pod.lifecycleGeneration,
          start: fresh.pod.startCommitSha,
          baseBranch: fresh.pod.baseBranch,
          status: fresh.pod.status,
          originalRecovery: owner
            ? {
                requestId: owner.id,
                needsIntegration: !!owner.prepared?.baseIntegrationRequired && !owner.selected,
                pinnedBase: owner.prepared?.baseCommitSha ?? null,
              }
            : null,
          candidates: summaries,
          inputCount: ctx.config.work.inputBundle?.files.length ?? 0,
          externalReferenceCount: ctx.config.references.length,
          launchAvailable: !!launch && !deps.pods.completionJournal?.hasImplementationHold(podId),
          launchBlocker: deps.pods.completionJournal?.hasImplementationHold(podId)
            ? 'The original contract has a recorded implementation hold. Saved bytes may be exported, but neither new-task mode can bind a separate scope. Start a separately scoped task through normal admission.'
            : launch
              ? ''
              : 'No independent runner and launch authority are qualified on this daemon. Export does not allocate compute or release any hold.',
        };
      });
    },
    prepare(
      podId: string,
      principal: JwtPayload,
      input: {
        requestId: string;
        candidateId: string;
        expectedDigest: string;
        mode: 'copy' | 'brief';
      },
    ) {
      return exclusive(async () => {
        prune();
        const until = Date.now() + INSPECTION_MS;
        const ctx = await authorized(podId, principal, until);
        const requestHash = configurationDigest(input);
        for (const prior of sealed.values()) {
          if (prior.identity !== ctx.identity || prior.requestId !== input.requestId) continue;
          if (prior.decision !== requestHash) throw stale();
          return prior.receipt;
        }
        if (sealed.size >= MAX_RECEIPTS) throw unavailable();
        const choice = candidates(ctx).find(
          (c) => c.id === input.candidateId && c.digest === input.expectedDigest,
        );
        if (!choice || (choice.kind === 'brief') !== (input.mode === 'brief')) throw stale();
        if (choice.blocker || (input.mode === 'copy' && !choice.source)) throw unavailable();
        const evidence =
          choice.source &&
          (await readRecoverableTree(choice.source, deps.roots, until).catch(() => {
            throw unavailable();
          }));
        const packet = Buffer.from(
          JSON.stringify(
            {
              task: ctx.config.task,
              contract: ctx.config.work.contract ?? null,
              specFiles: ctx.config.work.specFiles ?? [],
              specContextFiles: ctx.config.work.specContextFiles ?? [],
            },
            null,
            2,
          ),
        );
        if (packet.length > 512_000) throw unavailable();
        const files: RecoveryFile[] = [
          { path: 'brief.json', mode: '100644', bytes: packet },
          ...(evidence ? evidence.files.map((f) => ({ ...f, path: `source/${f.path}` })) : []),
        ];
        let total = files.reduce((sum, f) => sum + f.bytes.length, 0);
        const omittedInputs: Array<{ index: number; reason: string }> = [];
        const attachmentGrants: Sealed['attachmentGrants'] = [];
        const bundle = ctx.config.work.inputBundle;
        if (bundle) {
          let verified = false;
          try {
            if (deps.inputs) {
              deps.inputs.assert(bundle, principal.oid);
              verified = true;
            }
          } catch {
            /* No shared read fallback. */
          }
          for (const [index, file] of bundle.files.entries()) {
            const ref = { bundleId: bundle.id, path: file.path, sha256: file.sha256 };
            if (
              !verified ||
              !(await bounded(
                (signal) =>
                  policy?.authorizeInput?.(ctx.subject, ref, signal) ?? Promise.resolve(false),
                until,
              ).catch(() => false))
            ) {
              omittedInputs.push({
                index,
                reason: 'Sealed owner-bound input or explicit input export grant unavailable.',
              });
              continue;
            }
            const target = `inputs/${file.path}`;
            if (file.byteLength > RECOVERY_FILE_BYTES || total + file.byteLength > RECOVERY_BYTES) {
              omittedInputs.push({ index, reason: 'Input exceeds the recovery size bound.' });
              continue;
            }
            try {
              assertInertPaths([...files.map((f) => f.path), target]);
              const bytes = deps.inputs?.read(bundle.id, principal.oid, index);
              if (!bytes || bytes.length !== file.byteLength || recoveryHash(bytes) !== file.sha256)
                throw unavailable();
              files.push({ path: target, mode: '100644', bytes });
              total += bytes.length;
              attachmentGrants.push(ref);
            } catch {
              omittedInputs.push({
                index,
                reason: 'Input path or saved bytes could not be safely verified.',
              });
            }
          }
        }
        if (total > RECOVERY_BYTES || files.length > 2_051) throw unavailable();
        assertInertPaths(files.map((f) => f.path));
        // Scan a detached byte view so policy code cannot mutate the verified export.
        await requireContentPass(
          ctx,
          files.map((f) => ({ path: f.path, bytes: Buffer.from(f.bytes) })),
          until,
        );
        const fresh = await authorized(podId, principal, until);
        if (!candidates(fresh).some((c) => c.id === choice.id && c.digest === choice.digest))
          throw stale();
        const exports = files.map(releaseFile);
        const manifest = JSON.stringify({
          version: 1,
          podId,
          decision: requestHash,
          candidate: metadata(choice),
          repository: ctx.subject.repository,
          repositoryId: ctx.subject.repositoryId,
          launchDigest: ctx.config.digest,
          externalReferencesOmitted: ctx.config.references.length,
          start: ctx.pod.startCommitSha,
          baseBranch: ctx.pod.baseBranch,
          createdAt: new Date().toISOString(),
          changes: evidence ? evidence.changes : null,
          omittedInputs,
          exclusions: [
            'No Git history, live workspace, runtime state, validation result, authority or custody is included.',
          ],
          files: exports.map(({ base64: _, ...file }) => file),
        });
        const expires = Date.now() + TTL_MS;
        const receipt: PreparedExport = {
          version: 1,
          id: randomUUID(),
          podId,
          expectedDigest: input.expectedDigest,
          manifestHash: recoveryHash(manifest),
          expiresAt: new Date(expires).toISOString(),
        };
        sealed.set(receipt.id, {
          receipt,
          identity: ctx.identity,
          requestId: input.requestId,
          decision: requestHash,
          expires,
          manifest,
          files: exports,
          attachmentGrants,
        });
        prune();
        return receipt;
      });
    },
    export(podId: string, principal: JwtPayload, id: string) {
      return exclusive(async () => {
        prune();
        const until = Date.now() + INSPECTION_MS;
        const ctx = await authorized(podId, principal, until);
        const record = sealed.get(id);
        if (!record || record.identity !== ctx.identity || record.receipt.podId !== podId)
          throw unavailable();
        for (const grant of record.attachmentGrants) {
          if (
            !(await bounded(
              (signal) =>
                policy?.authorizeInput?.(ctx.subject, grant, signal) ?? Promise.resolve(false),
              until,
            ).catch(() => false))
          )
            throw denied();
        }
        // Use the current scanner rules, not a stale scan receipt after policy changes.
        await requireContentPass(
          ctx,
          record.files.map((f) => ({ path: f.path, bytes: Buffer.from(f.base64, 'base64') })),
          until,
        );
        const fresh = await authorized(podId, principal, until);
        if (record.identity !== fresh.identity) throw stale();
        if (record.expires <= Date.now()) throw unavailable();
        return { ...record.receipt, manifest: record.manifest, files: record.files };
      });
    },
  };
}
export type RecoverableWork = ReturnType<typeof createRecoverableWork>;
