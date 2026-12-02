import { randomUUID } from 'node:crypto';
import {
  AutopodError,
  type EffectiveLaunchConfig,
  type JwtPayload,
  type LaunchRequest,
} from '@autopod/shared';
import type Database from 'better-sqlite3';
import { z } from 'zod';
import { admitLaunch } from '../configuration/launch-admission.js';
import {
  configurationDigest,
  type LaunchResolutionServices,
  resolveLaunch,
} from '../configuration/launch-resolver.js';
import type { LaunchSnapshotRepository } from '../configuration/launch-snapshot.js';
import type { WorktreeResult } from '../interfaces/worktree-manager.js';
import { inspectContractBase } from '../worktrees/contract-base-preflight.js';
import {
  type RecoveryPin,
  reconstructRecoveryGraph,
  sealRecoveryGraph,
} from '../worktrees/independent-recovery-graph.js';
import { type RecoverySource, RecoveryTreeLimit } from '../worktrees/recoverable-tree.js';
import { hasImplementationHold } from './implementation-hold.js';
import type { PodManager } from './pod-manager-contracts.js';
import type { RecoveryExportSubject } from './recoverable-work.js';

const TTL = 15 * 60_000;
const PACK_TTL = 24 * 60 * 60_000;
const MAX_PENDING = 8;
const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const reviewRecoveryLaunch = z
  .object({
    candidateId: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/),
    expectedDigest: digest,
    mode: z.enum(['copy', 'brief']),
    scope: z.string().trim().min(1).max(20_000),
    taskTokens: z.number().int().positive().max(100_000_000),
    reviewerTokens: z.number().int().positive().max(100_000_000),
    validationRetries: z.number().int().min(0).max(9),
  })
  .strict()
  .refine((value) => value.reviewerTokens <= value.taskTokens);
export const confirmRecoveryLaunch = z
  .object({
    requestId: z.uuid(),
    digest,
  })
  .strict();
type Draft = z.infer<typeof reviewRecoveryLaunch>;
type Confirm = z.infer<typeof confirmRecoveryLaunch>;

export const launchBlocked = (message: string, code = 'INDEPENDENT_LAUNCH_BLOCKED', status = 409) =>
  new AutopodError(message, code, status);
const stale = () =>
  launchBlocked(
    'The reviewed source, destination, policy or configuration changed. Review again.',
    'INDEPENDENT_LAUNCH_STALE',
  );
const unsupported = () =>
  launchBlocked(
    'No independent launch authority and qualified ordinary runner are configured.',
    'INDEPENDENT_LAUNCH_UNAVAILABLE',
    503,
  );
export const independentRecoveryActorScope = (principal: JwtPayload) =>
  configurationDigest([principal.oid, principal.iss, principal.aud]);

interface Selection {
  subject: RecoveryExportSubject;
  original: EffectiveLaunchConfig;
  generation: number;
  candidate: { id: string; kind: string; digest: string; source?: RecoverySource };
  packetHash: string;
  /** Recheck this exact selection synchronously before transaction commit. */
  assertCurrent(): void;
}
interface Destination {
  config: EffectiveLaunchConfig;
  subject: RecoveryExportSubject;
  branch: string;
  baseBranch: string;
}
export interface IndependentRecoveryAuthority {
  /**
   * Read-only evidence from current exact-repository protected-target/tip, output-ref absence,
   * host + provider + required-check qualification, human launch permission and NEW budget.
   * Must not infer any grant from the export policy or historical configuration.
   */
  check(
    destination: Destination,
    signal: AbortSignal,
  ): Promise<
    | { allowed: false; reason: string; code: 'budget' | 'permission' | 'runner' | 'destination' }
    | {
        allowed: true;
        qualification: string;
        /** Trusted ordinary base receipt; complete private bare source, even for an explicit restart. */
        normalBase: RecoverySource;
        /** Synchronous lease/quotas/uniqueness/permission recheck in the ordinary DB transaction. */
        assertCurrent(): void;
      }
  >;
}
interface Provenance extends RecoveryPin {
  originalPodId: string;
  originalTaskId: string;
  generation: number;
  candidateId: string;
  sourceKind: string;
  sourceDigest: string;
  packetHash: string;
  repository: string;
  baseBranch: string;
  branch: string;
  qualification: string;
}
interface Binding {
  request_id: string;
  original_pod_id: string;
  new_pod_id: string;
  actor_scope: string;
  decision_digest: string;
  launch_digest: string;
  provenance: string;
  pack_hash: string;
  pack_expires_at: number;
}
export function readIndependentRecoveryBinding(db: Database.Database, podId: string) {
  return db
    .prepare(`SELECT request_id,original_pod_id,new_pod_id,actor_scope,decision_digest,
    launch_digest,provenance,pack_hash,pack_expires_at FROM independent_recovery_launches WHERE new_pod_id=?`)
    .get(podId) as Binding | undefined;
}

export type PrepareIndependentRecovery = (
  binding: Binding,
  config: EffectiveLaunchConfig,
) => Promise<{ worktree: WorktreeResult; base: string; cleanup(): Promise<void> }>;

/** Hook for provisioning, not a way for clients to provide a path or substitute an unpinned remote. */
export function createIndependentRecoveryWorkspace(
  db: Database.Database,
  root: string,
  assertStillQualified: (binding: Provenance, config: EffectiveLaunchConfig) => Promise<void>,
): PrepareIndependentRecovery {
  return async (binding, config) => {
    try {
      const pin = JSON.parse(binding.provenance) as Provenance;
      if (
        config.digest !== binding.launch_digest ||
        config.execution.target !== 'local' ||
        config.repository?.config.remote !== pin.repository ||
        config.work.branch !== pin.branch ||
        config.work.baseBranch !== pin.baseBranch ||
        binding.pack_expires_at <= Date.now()
      )
        throw stale();
      await assertStillQualified(pin, config);
      const row = db
        .prepare('SELECT pack FROM independent_recovery_launches WHERE new_pod_id=?')
        .get(binding.new_pod_id) as { pack: Buffer | null } | undefined;
      if (!row?.pack)
        throw launchBlocked(
          'The independently reviewed Git graph is missing or expired. No alternate source was used.',
        );
      const reconstructed = await reconstructRecoveryGraph(
        root,
        pin,
        row.pack,
        binding.pack_hash,
        Date.now() + 20_000,
        pin,
      );
      return { ...reconstructed, base: pin.base };
    } catch (error) {
      if (error instanceof RecoveryTreeLimit || error instanceof AutopodError)
        throw launchBlocked(error.message);
      throw launchBlocked(
        'The reviewed Git graph is missing or could not be reconstructed in an isolated checkout. No remote substitute was attempted.',
      );
    }
  };
}

export function createIndependentRecoveryLaunch(deps: {
  db: Database.Database;
  authority: IndependentRecoveryAuthority;
  roots: readonly string[];
  workspaceRoot: string;
  resolution: LaunchResolutionServices;
  snapshots: LaunchSnapshotRepository;
  manager: Pick<PodManager, 'prepareResolvedSession'>;
  /** Includes normal admission readiness/cutover and security policy. */
  assertNormalAdmission(config: EffectiveLaunchConfig): void;
  select(podId: string, principal: JwtPayload, draft: Draft, until: number): Promise<Selection>;
}) {
  type Decision = {
    scope: string;
    draft: Draft;
    raw: LaunchRequest;
    binding: Provenance;
    digest: string;
    expires: number;
    pack: Buffer;
    hash: string;
  };
  const previews = new Map<string, Decision>();
  function assertIndependentScope(podId: string) {
    // Both v1 modes carry the original brief/contract. Free-text scope cannot
    // prove exclusion of held facts. No-compute export is independently available.
    if (hasImplementationHold(deps.db, podId))
      throw launchBlocked(
        'Saved work has an implementation hold. This recovery carries the original brief and contract and cannot bind a distinct scope. Start a separately scoped task through normal admission.',
        'IMPLEMENTATION_HELD',
      );
  }
  function prune() {
    for (const [id, decision] of previews) if (decision.expires <= Date.now()) previews.delete(id);
  }
  let timer: NodeJS.Timeout | undefined;
  function schedulePrune() {
    clearTimeout(timer);
    if (!previews.size) return;
    timer = setTimeout(
      () => {
        prune();
        schedulePrune();
      },
      Math.max(1, Math.min(...[...previews.values()].map((item) => item.expires)) - Date.now()),
    );
    timer.unref();
  }
  let reviewing = false;
  const confirming = new Set<string>();

  function prior(id: string) {
    return deps.db
      .prepare(
        'SELECT request_id,original_pod_id,new_pod_id,actor_scope,decision_digest FROM independent_recovery_launches WHERE request_id=?',
      )
      .get(id) as Binding | undefined;
  }
  function assertUnique(podId: string, branch: string) {
    if (
      deps.db
        .prepare('SELECT 1 FROM independent_recovery_launches WHERE original_pod_id=?')
        .get(podId)
    )
      throw launchBlocked(
        'An independent task already owns this launch slot. Observe its exact receipt; a second launch is not supported.',
        'INDEPENDENT_LAUNCH_EXISTS',
      );
    if (deps.db.prepare('SELECT 1 FROM retained_pods WHERE branch=? LIMIT 1').get(branch))
      throw launchBlocked(
        'The reviewed output branch is already in use.',
        'INDEPENDENT_BRANCH_IN_USE',
      );
  }
  async function check(destination: Destination, until: number) {
    const left = until - Date.now();
    if (left <= 0) throw stale();
    const signal = AbortSignal.timeout(left);
    const grant = await deps.authority.check(destination, signal);
    if (signal.aborted) throw stale();
    if (!grant.allowed)
      throw launchBlocked(
        grant.reason,
        `INDEPENDENT_LAUNCH_${grant.code.toUpperCase()}`,
        grant.code === 'permission' ? 403 : 409,
      );
    if (!grant.qualification.trim() || grant.normalBase.head !== grant.normalBase.base)
      throw unsupported();
    return grant;
  }
  function checkConfig(original: EffectiveLaunchConfig, config: EffectiveLaunchConfig) {
    if (
      config.repository?.id !== original.repository?.id ||
      config.repository?.config.remote !== original.repository?.config.remote
    )
      throw stale();
    if (
      config.execution.target !== 'local' ||
      config.resolvedEnvironment.platform?.startsWith('linux/') !== true ||
      config.intent !== 'task' ||
      config.workflow.agentMode !== 'auto' ||
      config.workflow.output !== 'pr' ||
      config.workflow.completion !== 'approval' ||
      config.worker ||
      config.pim.length ||
      Object.keys(config.resolvedExecution.sidecars).length ||
      config.repository?.setup.integrations.deployment?.enabled
    )
      throw launchBlocked(
        'This profile/backend is not qualified for independent recovery. Only ordinary local Docker Tasks with human PR approval are supported.',
      );
    if (
      !config.workflow.validationPhases.includes('review') ||
      original.workflow.validationPhases.some(
        (phase) => !config.workflow.validationPhases.includes(phase),
      ) ||
      (original.workflow.advisoryBrowserQaEnabled && !config.workflow.advisoryBrowserQaEnabled)
    )
      throw launchBlocked(
        'The current profile does not preserve mandatory checks and separate review. No checks were waived.',
      );
    const keys = [
      'validationSetupCommand',
      'lintCommand',
      'sastCommand',
      'buildCommand',
      'testCommand',
      'startCommand',
      'healthPath',
      'smokePages',
      'dependencyAudit',
      'buildWorkDir',
    ] as const;
    for (const key of keys) {
      if (
        configurationDigest([original.repository?.setup[key] ?? null]) !==
        configurationDigest([config.repository?.setup[key] ?? null])
      )
        throw launchBlocked(
          `The original check configuration changed (${key}). Review it in normal task configuration before launching.`,
        );
    }
  }
  const receipt = (b: Binding) => ({
    version: 1 as const,
    originalPodId: b.original_pod_id,
    requestId: b.request_id,
    digest: b.decision_digest,
    podId: b.new_pod_id,
  });
  function observe(podId: string, principal: JwtPayload, requestId: string) {
    const record = prior(requestId);
    if (
      principal.operatorPrincipal !== 'delegated-user' ||
      !principal.roles.some((role) => role === 'admin' || role === 'operator') ||
      !record ||
      record.original_pod_id !== podId ||
      record.actor_scope !== independentRecoveryActorScope(principal)
    )
      throw launchBlocked(
        'No admission is visible for this exact request. This is not permission to resubmit.',
        'INDEPENDENT_LAUNCH_NOT_FOUND',
        404,
      );
    return receipt(record);
  }
  return {
    observe,
    async review(podId: string, principal: JwtPayload, draft: Draft) {
      if (reviewing)
        throw launchBlocked('A recovery review is already reading source. Try again shortly.');
      reviewing = true;
      try {
        prune();
        if (previews.size >= MAX_PENDING)
          throw launchBlocked('Too many reviews are pending; wait for expiration.');
        const until = Date.now() + 25_000;
        const selection = await deps.select(podId, principal, draft, until);
        assertIndependentScope(podId);
        const { original, subject, candidate, packetHash } = selection;
        const requestId = randomUUID();
        const branch = `autopod/recovery-${requestId}`;
        const baseBranch = original.work.baseBranch ?? original.repository?.setup.defaultBranch;
        if (!baseBranch) throw unsupported();
        assertUnique(podId, branch);
        const raw: LaunchRequest = {
          repositoryId: subject.repositoryId,
          referenceRepositories: [],
          repositorySetupId: original.repository?.setup.id,
          profileId: original.profileId,
          intent: 'task',
          requestId,
          task: `New independent task scope:\n${draft.scope}\n\nOriginal frozen brief (reference only; no permissions or prior outcomes):\n${original.task}`,
          work: {
            branch,
            baseBranch,
            contract: original.work.contract,
            inputBundle: original.work.inputBundle,
            specContextFiles: original.work.specContextFiles,
            touches: original.work.touches,
            doesNotTouch: original.work.doesNotTouch,
          },
          overrides: {
            workflow: {
              agentMode: 'auto',
              intent: 'task',
              output: 'pr',
              completion: 'approval',
              tokenBudget: draft.taskTokens,
              reviewerTokenBudget: draft.reviewerTokens,
              maxValidationAttempts: 1 + draft.validationRetries,
              tokenBudgetPolicy: 'hard',
              maxBudgetExtensions: 0,
            },
            pim: [],
          },
        };
        const config = await resolveLaunch(raw, deps.resolution, principal.oid);
        deps.assertNormalAdmission(config);
        checkConfig(original, config);
        const target = { config, subject, branch, baseBranch };
        const grant = await check(target, until);
        const source = draft.mode === 'copy' ? candidate.source : grant.normalBase;
        if (!source)
          throw launchBlocked(
            'Exact saved code is unavailable. Select another verified copy or explicitly restart from brief.',
          );
        const pin = { head: source.head, tree: source.tree, base: grant.normalBase.head };
        let sealed: Awaited<ReturnType<typeof sealRecoveryGraph>>;
        try {
          sealed = await sealRecoveryGraph(
            { ...source, ancestors: [...source.ancestors, pin.base] },
            deps.roots,
            until,
          );
          // Preview verifies that these actual packed bytes reconstruct and the declared contract
          // can inspect this exact normal base; neither check uses the original checkout.
          const probe = await reconstructRecoveryGraph(
            deps.workspaceRoot,
            pin,
            sealed.pack,
            sealed.hash,
            until,
            { repository: subject.repository, branch, baseBranch },
          );
          try {
            await inspectContractBase(
              probe.worktree.worktreePath,
              baseBranch,
              config.work.contract?.requiredFacts ?? [],
            );
          } finally {
            await probe.cleanup();
          }
        } catch (error) {
          throw launchBlocked(
            error instanceof RecoveryTreeLimit || error instanceof AutopodError
              ? error.message
              : 'The exact Git graph is unavailable, exceeds the supported bounds, or does not include the reviewed protected base. No alternate source was used.',
          );
        }
        // No launch was authorized by the export receipt. Preserve every required input and
        // recheck live grants + facts during confirmation.
        selection.assertCurrent();
        grant.assertCurrent();
        const binding: Provenance = {
          ...pin,
          originalPodId: podId,
          originalTaskId: subject.taskId,
          generation: selection.generation,
          candidateId: candidate.id,
          sourceKind: candidate.kind,
          sourceDigest: candidate.digest,
          packetHash,
          branch,
          baseBranch,
          repository: subject.repository,
          qualification: grant.qualification,
        };
        const scope = independentRecoveryActorScope(principal);
        const expires = Date.now() + TTL;
        const review = {
          version: 1 as const,
          requestId,
          ...binding,
          mode: draft.mode,
          scope: draft.scope,
          profileId: config.profileId,
          profileName:
            config.revisions.find((r) => r.id === config.profileId && r.kind === 'profile')?.name ??
            config.profileId,
          platform: config.resolvedEnvironment.platform,
          runtime: config.ai.main.runtime,
          model: config.ai.main.model,
          checks: config.workflow.validationPhases,
          requiredFacts: config.work.contract?.requiredFacts ?? [],
          contract: config.work.contract ?? null,
          originalBrief: original.task,
          attachments:
            config.work.inputBundle?.files.map(({ path, sha256 }) => ({ path, sha256 })) ?? [],
          taskTokens: draft.taskTokens,
          reviewerTokens: draft.reviewerTokens,
          validationRetries: draft.validationRetries,
          expiresAt: new Date(expires).toISOString(),
        };
        const digest = configurationDigest([scope, review, config.digest, sealed.hash]);
        previews.set(requestId, {
          scope,
          draft,
          raw: { ...raw, expectedDigest: config.digest },
          binding,
          digest,
          expires,
          pack: sealed.pack,
          hash: sealed.hash,
        });
        schedulePrune();
        return { ...review, digest };
      } finally {
        reviewing = false;
      }
    },
    async confirm(podId: string, principal: JwtPayload, input: Confirm) {
      const existing = prior(input.requestId);
      if (existing) {
        const observed = observe(podId, principal, input.requestId);
        if (observed.digest !== input.digest) throw stale();
        return observed;
      }
      prune();
      const decision = previews.get(input.requestId);
      if (
        !decision ||
        decision.scope !== independentRecoveryActorScope(principal) ||
        decision.binding.originalPodId !== podId ||
        decision.digest !== input.digest
      )
        throw stale();
      if (confirming.has(input.requestId))
        throw launchBlocked(
          'This exact request is being checked. Observe it rather than submitting again.',
          'INDEPENDENT_CONFIRM_IN_PROGRESS',
        );
      confirming.add(input.requestId);
      try {
        const until = Math.min(decision.expires, Date.now() + 25_000);
        const selection = await deps.select(podId, principal, decision.draft, until);
        assertIndependentScope(podId);
        const { binding, raw } = decision;
        const prepare = deps.manager.prepareResolvedSession?.bind(deps.manager);
        if (!prepare) throw unsupported();
        let assertGrant: (() => void) | undefined;
        const admitted = await admitLaunch({
          request: raw,
          actorId: principal.oid,
          requestBinding: `independent-recovery:${input.digest}`,
          services: deps.resolution,
          snapshots: deps.snapshots,
          assertResolved: async (config) => {
            deps.assertNormalAdmission(config);
            checkConfig(selection.original, config);
            const fresh = await check(
              {
                config,
                subject: selection.subject,
                branch: binding.branch,
                baseBranch: binding.baseBranch,
              },
              until,
            );
            if (
              fresh.normalBase.head !== binding.base ||
              (decision.draft.mode === 'brief' && fresh.normalBase.tree !== binding.tree) ||
              fresh.qualification !== binding.qualification ||
              selection.packetHash !== binding.packetHash
            )
              throw stale();
            assertGrant = fresh.assertCurrent;
          },
          preparePod: async (config) => {
            const insert = await prepare(config, principal.oid, undefined, {
              type: 'human',
              userId: principal.oid,
            });
            return () => insert().id;
          },
          createPod: () => {
            throw unsupported();
          },
          authorize: () => (newPodId, config) => {
            if (Date.now() >= until || !assertGrant) throw stale();
            assertIndependentScope(podId);
            selection.assertCurrent();
            assertGrant();
            deps.resolution.store.assertCurrent(config.revisions);
            deps.assertNormalAdmission(config);
            // The normal insertion already produced the new row; ignore precisely that row here.
            if (
              deps.db
                .prepare('SELECT 1 FROM retained_pods WHERE branch=? AND id<>? LIMIT 1')
                .get(binding.branch, newPodId) ||
              deps.db
                .prepare('SELECT 1 FROM independent_recovery_launches WHERE original_pod_id=?')
                .get(podId)
            )
              throw stale();
            deps.db
              .prepare(
                'UPDATE independent_recovery_launches SET pack=NULL WHERE pack_expires_at<=? AND pack IS NOT NULL',
              )
              .run(Date.now());
            const { n } = deps.db
              .prepare(
                'SELECT count(*) AS n FROM independent_recovery_launches WHERE pack IS NOT NULL',
              )
              .get() as { n: number };
            if (n >= MAX_PENDING)
              throw launchBlocked('Private graph storage is full. No new task was admitted.');
            deps.db
              .prepare(`INSERT INTO independent_recovery_launches VALUES (?,?,?,?,?,?,?,?,?,?)`)
              .run(
                input.requestId,
                podId,
                newPodId,
                decision.scope,
                decision.digest,
                config.digest,
                JSON.stringify(binding),
                decision.pack,
                decision.hash,
                Date.now() + PACK_TTL,
              );
          },
        });
        previews.delete(input.requestId);
        schedulePrune();
        const result = observe(podId, principal, input.requestId);
        if (admitted.podId !== result.podId) throw stale();
        return result;
      } finally {
        confirming.delete(input.requestId);
      }
    },
  };
}

export type IndependentRecoveryLaunch = ReturnType<typeof createIndependentRecoveryLaunch>;
