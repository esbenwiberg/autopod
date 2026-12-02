import { createHash, randomUUID } from 'node:crypto';
import { AutopodError, type JwtPayload, type Pod } from '@autopod/shared';
import type Database from 'better-sqlite3';
import { z } from 'zod';
import { createConfigurationStore } from '../configuration/configuration-store.js';
import { createLaunchSnapshotRepository } from '../configuration/launch-snapshot.js';
import { canonicalMergePrIdentity } from '../worktrees/merge-pr-identity.js';
import { assertMergeRepository, sourceCommit } from '../worktrees/merge-source-identity.js';
import type { SourceInspectionDiagnostic } from '../worktrees/source-inspection-diagnostic.js';
import type { PodRepository } from './pod-repository.js';

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const unsupported = () =>
  new AutopodError(
    'Frozen repository/base or task binding is unavailable. No association was recorded.',
    'TASK_DELIVERY_BINDING_UNAVAILABLE',
    409,
  );
const denied = () =>
  new AutopodError(
    'An authenticated human operator who owns this pod is required.',
    'DELIVERY_DISPOSITION_DENIED',
    403,
  );
const conflict = () =>
  new AutopodError(
    'Task delivery binding or request identity changed. Read the current disposition before recording a new association.',
    'TASK_DELIVERY_CONFLICT',
    409,
  );
export const reportTaskDelivery = z
  .object({
    requestKey: z.string().uuid(),
    expectedGeneration: z.number().int().nonnegative().safe(),
    expectedBinding: z.string().regex(/^[0-9a-f]{64}$/),
    relation: z.literal('independent_reimplementation'),
    prUrl: z.string().max(2048),
    reason: z.string().trim().min(1).max(1024),
  })
  .strict();

type SourceRelation = 'exact_source' | 'includes_source' | 'unknown';
interface ProviderDelivery {
  kind: 'provider_merged';
  origin: 'merge_journal' | 'external_approval_receipt' | 'retained_finalization';
  scope: 'published_source' | 'retained_candidate';
  operationId: string;
  generation: number;
  prUrl: string;
  provider: 'github' | 'ado';
  repository: string;
  baseBranch: string;
  branch: string;
  relation: SourceRelation;
  headSha: string;
  treeSha: string | null;
  mergedHeadSha: string;
  observedAt: string;
}
interface ReportedDelivery {
  kind: 'reported';
  origin: 'human_task_association';
  scope: 'task_only';
  operationId: string;
  generation: number;
  prUrl: string;
  provider: 'github' | 'ado';
  repository: string;
  baseBranch: string;
  relation: 'independent_reimplementation';
  actor: { type: 'human'; userId: string };
  reason: string;
  observedAt: string;
}
type CustodyDisposition = 'held' | 'cleanup_pending' | 'released_confirmed' | 'unknown';
interface ResourceDisposition {
  resourceRef: string;
  kind: 'sandbox' | 'docker_container' | 'docker_sidecar' | 'worktree' | 'other';
  disposition: CustodyDisposition;
  // Holds and accepted cleanup request receipts are not presence observations.
  presence: 'unverified' | 'absent_confirmed';
  executionNamespace?: 'recorded' | 'unverified';
}
interface CustodyRecord {
  operationId: string;
  generation: number;
  origin:
    | 'post_merge_inspection'
    | 'external_approval_receipt'
    | 'retained_finalization'
    | 'operator_disposal';
  disposition: CustodyDisposition;
  reports: 'pending' | 'unknown';
  resources: ResourceDisposition[];
  diagnostic?: SourceInspectionDiagnostic['code'];
  observedAt?: string;
  blocker?: 'sandbox_unsupported' | 'operator_reconciliation_required';
}
export interface DeliveryDisposition {
  contract: 'delivery-disposition-v1';
  podId: string;
  generation: number;
  asOf: string;
  execution: { status: Pod['status']; validation: string | null };
  associationBinding: string | null;
  delivery: (ProviderDelivery | ReportedDelivery)[];
  deliveryReconciliationRequired: boolean;
  custody: {
    disposition: CustodyDisposition;
    records: CustodyRecord[];
    costs: 'may_continue' | 'unknown';
  };
  unavailable: string[];
}

function pr(raw: string) {
  const prUrl = canonicalMergePrIdentity(raw);
  const provider = prUrl.startsWith('https://github.com/') ? 'github' : 'ado';
  const repository = prUrl.slice(
    0,
    prUrl.lastIndexOf(provider === 'github' ? '/pull/' : '/pullrequest/'),
  );
  return { prUrl, repository, provider } as const;
}
function proof(
  input: Omit<ProviderDelivery, 'provider' | 'repository'>,
  targetRepository: string,
): ProviderDelivery {
  const identity = pr(input.prUrl);
  assertMergeRepository(
    { repository: targetRepository, branch: input.branch, baseBranch: input.baseBranch },
    identity.repository,
  );
  if (
    !sourceCommit(input.headSha) ||
    !sourceCommit(input.mergedHeadSha) ||
    !Number.isFinite(Date.parse(input.observedAt))
  )
    throw new Error('Unverifiable delivery receipt');
  return { ...input, ...identity, treeSha: sourceCommit(input.treeSha) ?? null };
}

export interface DeliveryDispositionService {
  read(podId: string, principal?: JwtPayload | null): DeliveryDisposition;
  report(
    podId: string,
    principal: JwtPayload | null | undefined,
    input: z.infer<typeof reportTaskDelivery>,
  ): ReportedDelivery;
}

export function createDeliveryDisposition(
  db: Database.Database,
  pods: PodRepository,
): DeliveryDispositionService {
  function subject(podId: string, principal?: JwtPayload | null): Pod {
    if (
      principal?.operatorPrincipal !== 'delegated-user' ||
      !principal.oid?.trim() ||
      !principal.iss?.trim() ||
      typeof principal.aud !== 'string' ||
      !principal.aud.trim() ||
      !principal.roles.some((r) => r === 'operator' || r === 'admin')
    )
      throw denied();
    let pod: Pod;
    try {
      pod = pods.getOrThrow(podId);
    } catch {
      throw denied();
    }
    if (pod.userId !== principal.oid) throw denied();
    return pod;
  }
  function frozen(pod: Pod) {
    const launch = pod.launchConfigDigest
      ? createLaunchSnapshotRepository(db, createConfigurationStore(db)).getOriginal(pod.id)
      : null;
    const repository =
      launch?.repository?.config.remote ??
      (!pod.launchConfigDigest ? pod.profileSnapshot?.repoUrl : null);
    const provider =
      launch?.repository?.config.provider ??
      (!pod.launchConfigDigest ? pod.profileSnapshot?.prProvider : null);
    const baseBranch = launch
      ? (launch.work.baseBranch ?? launch.repository?.setup.defaultBranch)
      : (pod.baseBranch ?? pod.profileSnapshot?.defaultBranch);
    if (
      !repository ||
      (provider !== 'github' && provider !== 'ado') ||
      !baseBranch ||
      (pod.baseBranch && pod.baseBranch !== baseBranch)
    )
      throw unsupported();
    // Bind both the immutable launch and the exact currently selected generation/task/source.
    const binding = digest([
      pod.id,
      pod.lifecycleGeneration,
      pod.userId,
      pod.task,
      pod.branch,
      pod.startCommitSha,
      pod.prUrl,
      launch?.digest,
      repository,
      provider,
      baseBranch,
    ]);
    return { binding, repository, provider, baseBranch };
  }
  const report = db.transaction(
    (
      podId: string,
      principal: JwtPayload | null | undefined,
      input: z.infer<typeof reportTaskDelivery>,
    ) => {
      const pod = subject(podId, principal);
      const target = frozen(pod);
      if (
        pod.lifecycleGeneration !== input.expectedGeneration ||
        target.binding !== input.expectedBinding
      )
        throw conflict();
      const identity = pr(input.prUrl);
      if (target.provider !== identity.provider) throw conflict();
      assertMergeRepository(
        { repository: target.repository, branch: pod.branch, baseBranch: target.baseBranch },
        identity.repository,
      );
      const hash = digest([
        pod.userId,
        principal?.iss,
        principal?.aud,
        input.expectedGeneration,
        input.expectedBinding,
        identity.prUrl,
        input.reason,
      ]);
      const prior = db
        .prepare(
          'SELECT request_hash,receipt FROM reported_task_deliveries WHERE pod_id=? AND request_key=?',
        )
        .get(podId, input.requestKey) as { request_hash: string; receipt: string } | undefined;
      if (prior) {
        if (prior.request_hash !== hash) throw conflict();
        return JSON.parse(prior.receipt) as ReportedDelivery;
      }
      const receipt: ReportedDelivery = {
        kind: 'reported',
        origin: 'human_task_association',
        scope: 'task_only',
        operationId: randomUUID(),
        generation: pod.lifecycleGeneration,
        ...identity,
        baseBranch: target.baseBranch,
        relation: input.relation,
        actor: { type: 'human', userId: pod.userId },
        reason: input.reason,
        observedAt: new Date().toISOString(),
      };
      db.prepare(`INSERT INTO reported_task_deliveries
        (id,pod_id,generation,request_key,request_hash,task_binding,receipt) VALUES(?,?,?,?,?,?,?)`).run(
        receipt.operationId,
        podId,
        receipt.generation,
        input.requestKey,
        hash,
        target.binding,
        JSON.stringify(receipt),
      );
      return receipt;
    },
  ).immediate;

  function read(podId: string, principal?: JwtPayload | null): DeliveryDisposition {
    const pod = subject(podId, principal);
    const delivery: DeliveryDisposition['delivery'] = [];
    const records: CustodyRecord[] = [];
    const unavailable: string[] = [];
    const observe = <T>(name: string, fn: () => T): T | undefined => {
      try {
        return fn();
      } catch {
        unavailable.push(name);
      }
    };
    const asOf = new Date().toISOString();
    let contradiction = false;
    observe('merge_journal', () => {
      for (const { entry, generation, relation, treeSha } of pods.mergeJournal?.listObserved?.(
        podId,
      ) ?? []) {
        const source = entry.result?.source;
        if (!source) continue;
        const { expectedHeadSha, prUrl } = entry.request.config;
        delivery.push(
          proof(
            {
              kind: 'provider_merged',
              origin: 'merge_journal',
              scope: 'published_source',
              operationId: entry.id,
              generation,
              prUrl,
              baseBranch: source.target.baseBranch,
              branch: source.target.branch,
              headSha: expectedHeadSha,
              treeSha,
              relation,
              mergedHeadSha: source.headSha,
              observedAt: source.observedAt,
            },
            source.target.repository,
          ),
        );
        contradiction ||= entry.prDisposition === 'closed';
      }
    });
    const resource = (
      operation: string,
      kind: ResourceDisposition['kind'],
      key: string,
      disposition: CustodyDisposition,
      absent = false,
    ): ResourceDisposition => ({
      resourceRef: digest([podId, operation, kind, key]),
      kind,
      disposition,
      presence: absent ? 'absent_confirmed' : 'unverified',
    });
    observe('external_approval_receipts', () => {
      for (const receipt of pods.externalDeliveries?.list(podId) ?? []) {
        records.push({
          operationId: receipt.id,
          generation: receipt.generation,
          origin: 'external_approval_receipt',
          disposition: 'held',
          reports: 'pending',
          resources: [
            resource(receipt.id, 'sandbox', receipt.retainedSandboxId, 'held'),
            resource(receipt.id, 'worktree', receipt.worktreePath, 'held'),
          ],
        });
        const merged = receipt.mergedHeadSha ?? receipt.headSha;
        delivery.push(
          proof(
            {
              kind: 'provider_merged',
              origin: 'external_approval_receipt',
              scope: 'retained_candidate',
              operationId: receipt.id,
              generation: receipt.generation,
              prUrl: receipt.prUrl,
              baseBranch: receipt.baseBranch,
              branch: receipt.branch,
              headSha: receipt.headSha,
              treeSha: receipt.treeSha,
              mergedHeadSha: merged,
              relation:
                merged === receipt.headSha
                  ? 'exact_source'
                  : receipt.ancestry
                    ? 'includes_source'
                    : 'unknown',
              observedAt: receipt.observedAt,
            },
            receipt.repository,
          ),
        );
      }
    });
    observe('retained_finalization', () => {
      const final = pods.retainedFinalizations?.get(podId);
      if (!final) return;
      const { receipt, binding } = final;
      const operationId = receipt.request.requestKey;
      records.push({
        operationId,
        generation: binding.generation,
        origin: 'retained_finalization',
        disposition: 'held',
        reports: 'unknown',
        resources: [
          ...binding.resources.map((id) =>
            resource(
              operationId,
              binding.target === 'sandbox' ? 'sandbox' : 'docker_container',
              id,
              'held',
            ),
          ),
          ...binding.sourceLocations.map((path) => resource(operationId, 'worktree', path, 'held')),
        ],
      });
      const evidence = final.evidence as null | {
        prUrl: string;
        target: { baseBranch: string; branch: string; repository: string };
        anchor: { head: string; tree: string | null };
        source?: { treeSha?: string };
        mergedHeadSha: string;
        ancestry?: unknown;
        observedAt: string;
      };
      if (!evidence || receipt.state !== 'finalized') return;
      delivery.push(
        proof(
          {
            kind: 'provider_merged',
            origin: 'retained_finalization',
            scope: 'retained_candidate',
            operationId,
            generation: binding.generation,
            prUrl: evidence.prUrl,
            baseBranch: evidence.target.baseBranch,
            branch: evidence.target.branch,
            headSha: evidence.anchor.head,
            treeSha: evidence.source?.treeSha ?? evidence.anchor.tree,
            relation:
              evidence.mergedHeadSha === evidence.anchor.head
                ? 'exact_source'
                : evidence.ancestry
                  ? 'includes_source'
                  : 'unknown',
            mergedHeadSha: evidence.mergedHeadSha,
            observedAt: evidence.observedAt,
          },
          evidence.target.repository,
        ),
      );
    });
    observe('delivery_cleanup_holds', () => {
      for (const hold of pods.deliveryCleanupHolds?.list(podId) ?? []) {
        const id = hold.intent_id;
        const diagnostic = JSON.parse(hold.diagnostic) as SourceInspectionDiagnostic;
        const containerKind = hold.execution_target === 'sandbox' ? 'sandbox' : 'docker_container';
        records.push({
          operationId: id,
          generation: hold.generation,
          origin: 'post_merge_inspection',
          disposition: 'held',
          reports: 'unknown',
          diagnostic: diagnostic.code,
          observedAt: diagnostic.observedAt,
          blocker: 'operator_reconciliation_required',
          resources: [
            {
              ...resource(
                id,
                containerKind,
                hold.container_id ?? 'unbound',
                hold.container_id ? 'held' : 'unknown',
              ),
              executionNamespace: hold.execution_namespace ? 'recorded' : 'unverified',
            },
            resource(
              id,
              'worktree',
              hold.worktree_path ?? 'unbound',
              hold.worktree_path ? 'held' : 'unknown',
            ),
            ...(JSON.parse(hold.sidecar_ids) as string[]).map((sid) =>
              resource(id, 'docker_sidecar', sid, 'held'),
            ),
          ],
        });
      }
    });
    observe('operator_disposal', () => {
      const receipt = pods.operatorDisposals?.receipt(podId);
      if (!receipt) return;
      records.push({
        operationId: receipt.requestKey,
        generation: receipt.generation,
        origin: 'operator_disposal',
        disposition: receipt.state === 'cleanup_pending' ? 'cleanup_pending' : 'unknown',
        reports: 'unknown',
        blocker: receipt.cleanupBlocker,
        observedAt: receipt.acceptedAt,
        resources: (receipt.resources ?? []).map((r) =>
          resource(
            receipt.requestKey,
            r.kind === 'docker_container'
              ? r.kind
              : r.kind === 'host_worktree'
                ? 'worktree'
                : 'other',
            r.id,
            r.observedAbsent
              ? 'released_confirmed'
              : receipt.state === 'cleanup_pending'
                ? 'cleanup_pending'
                : 'unknown',
            r.observedAbsent,
          ),
        ),
      });
    });
    observe('reported_task_deliveries', () => {
      const rows = db
        .prepare('SELECT receipt FROM reported_task_deliveries WHERE pod_id=? ORDER BY rowid')
        .all(podId) as { receipt: string }[];
      delivery.push(...rows.map((row) => JSON.parse(row.receipt) as ReportedDelivery));
    });
    const current = new Map<string, ProviderDelivery>();
    for (const evidence of delivery) {
      if (evidence.kind !== 'provider_merged') continue;
      const previous = current.get(evidence.prUrl);
      if (
        previous &&
        (previous.mergedHeadSha !== evidence.mergedHeadSha ||
          previous.baseBranch !== evidence.baseBranch ||
          previous.branch !== evidence.branch)
      )
        contradiction = true;
      current.set(evidence.prUrl, evidence);
    }
    for (const evidence of delivery) {
      if (
        evidence.kind === 'reported' &&
        current.get(evidence.prUrl)?.generation === evidence.generation
      )
        contradiction = true;
    }
    const disposition = records.some((r) => r.disposition === 'held')
      ? 'held'
      : records.some((r) => r.disposition === 'cleanup_pending')
        ? 'cleanup_pending'
        : 'unknown';
    let associationBinding: string | null = null;
    try {
      associationBinding = frozen(pod).binding;
    } catch {
      /* Older rows may lack an immutable target. */
    }
    return {
      contract: 'delivery-disposition-v1',
      podId,
      generation: pod.lifecycleGeneration,
      asOf,
      execution: { status: pod.status, validation: pod.lastValidationResult?.overall ?? null },
      associationBinding,
      delivery,
      deliveryReconciliationRequired: contradiction,
      custody: {
        disposition,
        records,
        costs: disposition === 'unknown' ? 'unknown' : 'may_continue',
      },
      unavailable,
    };
  }
  return { read: db.transaction(read), report };
}
