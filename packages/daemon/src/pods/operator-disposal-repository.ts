import {
  AutopodError,
  type AzureSandboxKillPreview,
  type OperatorDisposalReceipt,
  type OperatorDisposalRequest,
  operatorDisposalRequestSchema,
  PodNotFoundError,
} from '@autopod/shared';
import type Database from 'better-sqlite3';
import { createDisposalVerificationJournal } from './operator-disposal-verification.js';

const conflict = (message: string): never => {
  throw new AutopodError(message, 'OPERATOR_DISPOSAL_CONFLICT', 409);
};
export function assertNoOperatorDisposal(db: Database.Database, podId: string): void {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='operator_disposal_intents'").get())
    return;
  if (
    db
      .prepare(
        `SELECT 1 FROM operator_disposal_intents WHERE pod_id=? OR task_id=(SELECT task_id FROM task_executions WHERE pod_id=?)
        OR pod_id IN (SELECT value FROM pods p,json_each(p.depends_on_pod_ids) WHERE p.id=?)
        OR pod_id=(SELECT depends_on_pod_id FROM pods WHERE id=?)`,
      )
      .get(podId, podId, podId, podId)
  )
    conflict(
      'Operator disposal fences this task. Read its History/Recovery receipt; no retry, start, publication or dependent release is authorized.',
    );
}
const SANDBOX_CLEANUP_UNSUPPORTED =
  'Azure sandbox cleanup is not supported. The request is recorded and fenced; no stop or delete was dispatched by this request. Retrying will not release the sandbox.';
const LEGACY_UNSUPPORTED =
  'Backend lacks independently verified exact cleanup support. Intent is durable; cleanup remains pending.';

type AzureSelection = Omit<AzureSandboxKillPreview, 'intent' | 'previewToken'> & {
  liveIds: string[];
  bindingHash: string;
};

export function assertNoAzureDisposalResource(db: Database.Database, sandboxId: string): void {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='operator_disposal_events'").get())
    return;
  if (
    db
      .prepare(`SELECT 1 FROM operator_disposal_events e, json_each(e.evidence,'$.sandboxIds') s
      WHERE e.kind='azure-selection-v1' AND s.value=?`)
      .get(sandboxId)
  )
    conflict('Confirmed Azure Kill owns this sandbox. Inspect the disposal receipt.');
}

export function createOperatorDisposalRepository(db: Database.Database) {
  type Row = {
    pod_id: string;
    request_key: string;
    generation: number;
    request: string;
    actor: string;
    subject: string;
    accepted_at: string;
  };
  const row = (id: string, key?: string) =>
    (key
      ? db
          .prepare('SELECT * FROM operator_disposal_intents WHERE pod_id=? AND request_key=?')
          .get(id, key)
      : db
          .prepare(
            'SELECT * FROM operator_disposal_intents WHERE pod_id=? ORDER BY rowid DESC LIMIT 1',
          )
          .get(id)) as Row | undefined;
  function receipt(id: string, key?: string): OperatorDisposalReceipt | null {
    const r = row(id, key);
    if (!r) return null;
    const events = db
      .prepare(
        'SELECT kind,evidence FROM operator_disposal_events WHERE pod_id=? AND request_key=? ORDER BY sequence',
      )
      .all(id, r.request_key) as { kind: string; evidence: string }[];
    const complete = [...events].reverse().find((e) => e.kind === 'complete');
    const selected = events.find((e) => e.kind === 'targets');
    const azureSelection = events.find((e) => e.kind === 'azure-selection-v1');
    const azure = azureSelection && (JSON.parse(azureSelection.evidence) as AzureSelection);
    const selectedTargets = azure
      ? azure.sandboxIds.map((id) => ({ kind: 'azure_sandbox', id, namespace: azure.scope }))
      : selected
        ? (JSON.parse(selected.evidence) as { kind: string; id: string; namespace: string }[])
        : [];
    const recoveryDispatched = events.some((e) => e.kind.startsWith('azure-recovery-delete:'));
    const effectTargets = events
      .filter(
        (e) =>
          e.kind.startsWith('stop:') ||
          e.kind.startsWith('stopped:') ||
          e.kind.startsWith('azure-recovery-delete:'),
      )
      .map((e) => JSON.parse(e.evidence).target)
      .filter(
        (t) =>
          t && typeof t === 'object' && typeof t.id === 'string' && typeof t.namespace === 'string',
      ) as { kind: string; id: string; namespace: string }[];
    const subjectAbsence = events.find((e) => e.kind === 'azure-subject-absent');
    const absentTarget: { kind: 'azure_sandbox'; id: string; namespace: string } | undefined =
      subjectAbsence && JSON.parse(subjectAbsence.evidence).target;
    const targets = [
      ...selectedTargets,
      ...effectTargets,
      ...(absentTarget ? [absentTarget] : []),
    ].filter((t, i, all) => all.findIndex((q) => q.kind === t.kind && q.id === t.id) === i);
    const closure = events.find(
      (e) => e.kind === (azure ? 'azure-sandbox-deletion-verified' : 'sandbox-execution-closed'),
    );
    const executionClosure = closure && JSON.parse(closure.evidence);
    const dockerClosure = events.find((e) => e.kind === 'docker-execution-closed');
    const sandboxUnsupported =
      !azure &&
      !complete &&
      !closure &&
      !recoveryDispatched &&
      JSON.parse(r.subject).execution_target === 'sandbox';
    const diagnostics = events
      .filter((e) => e.kind === 'diagnostic')
      .map((e) => JSON.parse(e.evidence).message);
    return {
      contract: azure ? 'azure-sandbox-kill-v1' : 'operator-disposal-v1',
      podId: id,
      generation: r.generation,
      requestKey: r.request_key,
      intent: JSON.parse(r.request).intent,
      actor: JSON.parse(r.actor),
      acceptedAt: r.accepted_at,
      scope: azure ? 'azure-sandboxes-only' : 'exact-pod-unpublished-resources',
      state:
        azure && closure
          ? 'sandbox_deleted'
          : complete
            ? JSON.parse(complete.evidence).state
            : 'cleanup_pending',
      ...(sandboxUnsupported && { cleanupBlocker: 'sandbox_unsupported' as const }),
      ...(executionClosure && {
        executionClosure: {
          proof: executionClosure.proof,
          observedAt: executionClosure.observedAt,
          observedBy: executionClosure.observedBy,
          scope: executionClosure.scope,
          sandboxIds: executionClosure.sandboxIds,
        },
      }),
      diagnostics: sandboxUnsupported
        ? [SANDBOX_CLEANUP_UNSUPPORTED, ...diagnostics.filter((m) => m !== LEGACY_UNSUPPORTED)]
        : diagnostics,
      ...(dockerClosure && { dockerExecutionClosure: JSON.parse(dockerClosure.evidence) }),
      resources: targets.map((t) => ({
        kind: t.kind,
        id: t.id,
        namespace: t.namespace,
        stopDispatched: events.some((e) => e.kind === `stop:${t.id}`),
        discardDispatched: events.some(
          (e) =>
            e.kind === `remove:${t.id}` ||
            e.kind === `azure-delete:${t.id}` ||
            e.kind === `azure-recovery-delete:${t.id}`,
        ),
        observedStopped: events.some((e) => e.kind === `stopped:${t.id}`),
        observedAbsent:
          events.some((e) => e.kind === `absent:${t.id}`) ||
          (t.kind === 'azure_sandbox' &&
            absentTarget?.id === t.id &&
            absentTarget?.namespace === t.namespace),
      })),
    };
  }
  function event(id: string, key: string, kind: string, evidence: unknown) {
    const result = db
      .prepare(
        'INSERT INTO operator_disposal_events(pod_id,request_key,kind,evidence,recorded_at) VALUES (?,?,?,?,?)',
      )
      .run(id, key, kind, JSON.stringify(evidence), new Date().toISOString());
    return Number(result.lastInsertRowid);
  }
  return {
    verification: createDisposalVerificationJournal(db, event),
    receipt,
    event,
    assertProviderAccountingFenced(id: string) {
      const attempt = db
        .prepare(`SELECT ordinal,
        julianday(started_at) <= julianday((
          SELECT accepted_at FROM operator_disposal_intents WHERE pod_id=@id ORDER BY rowid LIMIT 1
        )) AS preceded_fence
        FROM provider_attempts WHERE pod_id=@id AND ended_at IS NULL
        ORDER BY preceded_fence, ordinal LIMIT 1`)
        .get({ id }) as { ordinal: number; preceded_fence: number | null } | undefined;
      if (attempt && attempt.preceded_fence !== 1)
        conflict(
          `Provider attempt ${attempt.ordinal} postdates the disposal fence or lacks a valid start time.`,
        );
    },
    azureSelection(id: string, key: string): AzureSelection | null {
      const e = db
        .prepare(`SELECT evidence FROM operator_disposal_events
        WHERE pod_id=? AND request_key=? AND kind='azure-selection-v1'`)
        .get(id, key) as { evidence: string } | undefined;
      return e ? JSON.parse(e.evidence) : null;
    },
    azureClaims(id: string) {
      const membership = db
        .prepare(`SELECT e.task_id, e.parent_pod_id, t.root_pod_id,
        (SELECT count(*) FROM retained_task_executions WHERE task_id=e.task_id) AS members
        FROM task_executions e JOIN logical_tasks t ON t.id=e.task_id WHERE e.pod_id=?`)
        .get(id) as
        | { members: number; parent_pod_id: string | null; root_pod_id: string }
        | undefined;
      if (
        !membership ||
        membership.members !== 1 ||
        membership.parent_pod_id ||
        membership.root_pod_id !== id
      )
        conflict('Azure Kill requires an independently recorded standalone task.');
      if (
        db
          .prepare(`SELECT 1 FROM pods p WHERE p.id<>@id AND
          (p.linked_pod_id=@id OR p.fix_pod_id=@id OR p.depends_on_pod_id=@id OR EXISTS
            (SELECT 1 FROM json_each(p.depends_on_pod_ids) WHERE value=@id))
          UNION ALL SELECT 1 FROM managed_sandbox_allocations WHERE pod_id=@id
          UNION ALL SELECT 1 FROM pod_goals WHERE pod_id=@id
          UNION ALL SELECT 1 FROM pod_goal_processes WHERE pod_id=@id
          UNION ALL SELECT 1 FROM deletion_cleanup_intents WHERE pod_id=@id AND completed_at IS NULL
          UNION ALL SELECT 1 FROM recovery_forks WHERE parent_pod_id=@id
          UNION ALL SELECT 1 FROM retained_coding_continuations WHERE pod_id=@id
          UNION ALL SELECT 1 FROM artifact_checks_recoveries WHERE pod_id=@id
          UNION ALL SELECT 1 FROM stalled_worker_recoveries WHERE pod_id=@id
          UNION ALL SELECT 1 FROM retained_cleanup_requests WHERE pod_id=@id
          UNION ALL SELECT 1 FROM retained_finalizations WHERE pod_id=@id
          UNION ALL SELECT 1 FROM saved_work_draft_pr_operations WHERE pod_id=@id
            AND json_extract(body,'$.state') NOT IN ('published','cancelled')`)
          .get({ id })
      )
        conflict(
          'A linked pod, managed allocation, Goal, or competing cleanup/recovery owns this task.',
        );
      const workers = db
        .prepare(`SELECT id,generation,binding,ended_at,failure_category FROM task_agent_runs
        WHERE pod_id=? ORDER BY generation,cycle LIMIT 33`)
        .all(id) as Array<{
        id: string;
        generation: number;
        binding: string;
        ended_at: string | null;
        failure_category: string | null;
      }>;
      const validations = db
        .prepare(`SELECT binding,generation FROM validation_dispatches
        WHERE pod_id=? ORDER BY id LIMIT 33`)
        .all(id) as Array<{ binding: string; generation: number }>;
      return { workers, validations };
    },
    sandboxCandidates(id: string) {
      // Compute history discovers previously label-bound IDs, including a create
      // not reflected in pods.container_id. Its accounting state is not closure proof.
      const observed = db
        .prepare(`
        SELECT resource_key AS resourceKey,sandbox_id AS id
        FROM sandbox_compute_cost WHERE pod_id=? ORDER BY resource_key LIMIT 33`)
        .all(id) as { resourceKey: string; id: string }[];
      const claims = db
        .prepare(`
        SELECT container_id AS id FROM pods WHERE id=@id AND container_id IS NOT NULL
        UNION SELECT sandbox_id FROM managed_sandbox_allocations WHERE pod_id=@id
        UNION SELECT json_extract(binding,'$.resource.containerId') FROM task_agent_runs WHERE pod_id=@id
        UNION SELECT json_extract(binding,'$.containerId') FROM validation_dispatches WHERE pod_id=@id
        ORDER BY id LIMIT 33`)
        .all({ id }) as { id: string | null }[];
      return { observed, claims: claims.map((r) => r.id) };
    },
    scopedAzureValidationSubject(id: string, generation: number, scope: string, sandboxId: string) {
      return db
        .prepare(`SELECT d.id,d.binding FROM validation_dispatches d
        JOIN sandbox_compute_cost c ON c.pod_id=d.pod_id AND c.sandbox_id=@sandboxId AND c.resource_key=@resourceKey
          WHERE d.pod_id=@id AND d.generation=@generation
            AND json_extract(d.binding,'$.podId')=@id
            AND json_extract(d.binding,'$.generation')=@generation
            AND json_extract(d.binding,'$.executionTarget')='sandbox'
            AND json_extract(d.binding,'$.containerId')=@sandboxId
            AND json_extract(d.binding,'$.resourceScope')=@scope ORDER BY d.id LIMIT 33`)
        .all({
          id,
          generation,
          scope,
          sandboxId,
          resourceKey: JSON.stringify([scope, sandboxId]),
        }) as { id: string; binding: string }[];
    },
    assertSandboxUnshared(id: string, sandboxId: string) {
      if (
        db
          .prepare(`
        SELECT 1 FROM sandbox_compute_cost WHERE pod_id<>@id AND sandbox_id=@sandboxId
        UNION ALL SELECT 1 FROM pods WHERE id<>@id AND container_id=@sandboxId
        UNION ALL SELECT 1 FROM managed_sandbox_allocations WHERE pod_id<>@id AND sandbox_id=@sandboxId
        UNION ALL SELECT 1 FROM validation_dispatches WHERE pod_id<>@id AND json_extract(binding,'$.containerId')=@sandboxId
      `)
          .get({ id, sandboxId })
      )
        conflict('Another pod claims this sandbox.');
      this.assertStopUnshared(id, sandboxId);
    },
    assertAzureUnshared(id: string, sandboxId: string) {
      this.assertSandboxUnshared(id, sandboxId);
      if (
        db
          .prepare(`
        SELECT 1 FROM retained_pods WHERE id<>@id AND container_id=@sandboxId
        UNION ALL SELECT 1 FROM retained_task_agent_runs WHERE pod_id<>@id
          AND json_extract(binding,'$.resource.containerId')=@sandboxId
        UNION ALL SELECT 1 FROM retained_finalization_resources WHERE pod_id<>@id AND container_id=@sandboxId
        UNION ALL SELECT 1 FROM retained_checkpoint_recoveries WHERE pod_id<>@id AND container_id=@sandboxId
        UNION ALL SELECT 1 FROM artifact_checks_recoveries WHERE pod_id<>@id AND container_id=@sandboxId
        UNION ALL SELECT 1 FROM sandbox_recovery_requests WHERE pod_id<>@id AND sandbox_id=@sandboxId
        UNION ALL SELECT 1 FROM operator_disposal_events e,json_each(e.evidence,'$.sandboxIds') s
          WHERE e.pod_id<>@id AND e.kind='azure-selection-v1' AND s.value=@sandboxId
      `)
          .get({ id, sandboxId })
      )
        conflict('Another pod or recovery operation claims this sandbox.');
    },
    assertStopUnshared(id: string, containerId: string) {
      if (
        db
          .prepare(`SELECT 1 FROM retained_task_agent_runs WHERE pod_id<>? AND json_extract(binding,'$.resource.containerId')=?
        UNION ALL SELECT 1 FROM retained_pods WHERE id<>? AND container_id=?
        UNION ALL SELECT 1 FROM retained_allocation_attempts a JOIN retained_allocation_facts f ON f.attempt_id=a.id
        WHERE a.pod_id<>? AND a.role='container' AND json_extract(f.evidence,'$.id')=?`)
          .get(id, containerId, id, containerId, id, containerId)
      )
        conflict('A foreign historical worker or allocation claims this exact execution.');
    },
    assertDockerValidationHistory(id: string) {
      if (
        db
          .prepare(`SELECT 1 FROM task_retry_attempts a
          WHERE a.pod_id=? AND a.stage='validation' AND a.started_at IS NOT NULL AND (
            a.outcome IS NULL OR a.outcome NOT IN ('pass','nonretryable','transient','cancelled') OR NOT EXISTS (
              SELECT 1 FROM validation_dispatches d WHERE d.admission_id=a.id
              AND d.pod_id=a.pod_id AND d.task_id=a.task_id AND d.generation=a.generation
            )
          ) LIMIT 1`)
          .get(id)
      )
        conflict('Docker validation admission has incomplete execution history.');
    },
    assertSettledDockerRecovery(id: string, generation: number, engineId: string, ids: string[]) {
      const recovery = db
        .prepare(`SELECT s.*, r.id AS settled_run FROM stalled_worker_recoveries s
        LEFT JOIN task_agent_runs r ON r.id=json_extract(s.binding,'$.run.id')
          AND r.pod_id=s.pod_id AND r.ended_at IS NOT NULL
          AND r.generation=json_extract(s.binding,'$.run.generation')
          AND r.binding=json_extract(s.binding,'$.run.binding')
          AND json_extract(r.binding,'$.resource.executionTarget')='local'
          AND json_extract(r.binding,'$.resource.containerId')=s.container_id
        WHERE s.pod_id=? OR s.task_id=(SELECT task_id FROM task_executions WHERE pod_id=?)
        LIMIT 33`)
        .all(id, id) as {
        pod_id: string;
        task_id: string;
        container_id: string;
        binding: string;
        receipt: string;
        settled_run: string | null;
      }[];
      const member = db.prepare('SELECT task_id FROM task_executions WHERE pod_id=?').get(id) as
        | { task_id: string }
        | undefined;
      if (
        recovery.length > 32 ||
        recovery.some((row) => {
          const { run, resourceKey } = JSON.parse(row.binding);
          const receipt = JSON.parse(row.receipt);
          return (
            row.pod_id !== id ||
            row.task_id !== member?.task_id ||
            receipt.state !== 'settled' ||
            !receipt.settledAt ||
            !row.settled_run ||
            run.podId !== id ||
            run.generation < 1 ||
            run.generation > generation ||
            !ids.includes(row.container_id) ||
            resourceKey !== JSON.stringify(['docker', engineId, row.container_id])
          );
        })
      )
        conflict('Stalled worker recovery lacks settled custody of an exact Docker execution.');
    },
    dockerTargetClaims(id: string, generation: number) {
      const evidence = db
        .prepare(`SELECT e.kind,e.evidence FROM operator_disposal_events e
        JOIN operator_disposal_intents i ON i.pod_id=e.pod_id AND i.request_key=e.request_key
        WHERE e.pod_id=? AND i.generation=? AND
          (e.kind='targets' OR e.kind LIKE 'stop:%' OR e.kind LIKE 'stopped:%')
        ORDER BY e.sequence LIMIT 129`)
        .all(id, generation) as { kind: string; evidence: string }[];
      if (evidence.length > 128)
        conflict('Docker disposal target history exceeds the observation limit.');
      return evidence.flatMap((entry) => {
        const value = JSON.parse(entry.evidence);
        const targets = entry.kind === 'targets' ? value : [value.target];
        return targets.filter(
          (target: { kind?: string }) => target?.kind === 'docker_container',
        ) as { id: string; namespace: string }[];
      });
    },
    assertPublicationSettled(id: string) {
      if (
        db
          .prepare(`SELECT 1 FROM source_publication_intents i LEFT JOIN source_publication_receipts r ON r.intent_id=i.id
        WHERE i.pod_id=? AND r.intent_id IS NULL`)
          .get(id)
      )
        conflict(
          'An already admitted publication remains unconfirmed. Reconcile its original outcome; disposal cannot replay it or classify its resources unpublished.',
        );
    },
    admitEffect(
      id: string,
      key: string,
      kind: string,
      evidence: unknown,
      assertCurrent?: () => void,
    ): boolean {
      return db
        .transaction(() => {
          assertCurrent?.();
          const intent = row(id, key);
          if (!intent) throw new PodNotFoundError(id);
          if (
            db
              .prepare(`SELECT 1 FROM operator_disposal_events e JOIN operator_disposal_intents i
          ON i.pod_id=e.pod_id AND i.request_key=e.request_key
          WHERE e.pod_id=? AND i.generation=? AND e.kind=?`)
              .get(id, intent.generation, kind)
          )
            return false;
          event(id, key, kind, evidence);
          return true;
        })
        .immediate();
    },
    targets(id: string, key: string): import('./retained-cleanup-repository.js').Target[] | null {
      const e = db
        .prepare(
          "SELECT evidence FROM operator_disposal_events WHERE pod_id=? AND request_key=? AND kind='targets' ORDER BY sequence LIMIT 1",
        )
        .get(id, key) as { evidence: string } | undefined;
      return e ? JSON.parse(e.evidence) : null;
    },
    subject(id: string, key: string) {
      const r = row(id, key);
      if (!r) throw new PodNotFoundError(id);
      return JSON.parse(r.subject);
    },
    hasEvent(id: string, key: string, kind: string) {
      return !!db
        .prepare(
          'SELECT 1 FROM operator_disposal_events WHERE pod_id=? AND request_key=? AND kind=?',
        )
        .get(id, key, kind);
    },
    assertAvailable(id: string) {
      assertNoOperatorDisposal(db, id);
    },
    accept(
      id: string,
      input: OperatorDisposalRequest,
      actor: { type: 'human'; userId: string },
      azureAuthority?: { selection: AzureSelection; assertCurrent: () => void },
    ): OperatorDisposalReceipt {
      if (db.inTransaction)
        conflict('Disposal acceptance must commit independently before effects.');
      return db
        .transaction(() => {
          const request = operatorDisposalRequestSchema.parse(input);
          if (azureAuthority && request.intent !== 'azure-sandbox-kill')
            conflict('Azure DELETE authority cannot be attached to a legacy request.');
          if (!actor.userId.trim() || actor.type !== 'human')
            throw new AutopodError('Authenticated human required', 'UNAUTHORIZED', 401);
          const prior = row(id, request.requestKey);
          if (prior) {
            if (prior.request !== JSON.stringify(request) || prior.actor !== JSON.stringify(actor))
              conflict('Idempotency key belongs to another request or actor.');
            return receipt(id, request.requestKey)!;
          }
          const pod = db.prepare('SELECT * FROM pods WHERE id=?').get(id) as
            | Record<string, unknown>
            | undefined;
          if (!pod) throw new PodNotFoundError(id);
          if (pod.lifecycle_generation !== request.expectedGeneration)
            conflict('Stale generation; refresh the exact pod.');
          if (
            request.expectedContainerId !== undefined &&
            (pod.execution_target !== 'local' || pod.container_id !== request.expectedContainerId)
          )
            conflict('The previewed Docker container changed; refresh the exact pod.');
          const latest = receipt(id);
          if (request.intent === 'azure-sandbox-kill') {
            if (!azureAuthority) return conflict('Fresh exact Azure confirmation is required.');
            if (
              pod.execution_target !== 'sandbox' ||
              azureAuthority.selection.podId !== id ||
              azureAuthority.selection.generation !== request.expectedGeneration ||
              latest?.intent === 'azure-sandbox-kill'
            )
              conflict('Fresh exact Azure confirmation is required. Read any existing receipt.');
            azureAuthority.assertCurrent();
          } else if (latest && !(latest.intent === 'kill' && request.intent === 'delete'))
            conflict(
              'Read the existing receipt; only an explicit Kill to Delete upgrade creates another intent.',
            );
          const task = db.prepare('SELECT task_id FROM task_executions WHERE pod_id=?').get(id) as
            | { task_id: string }
            | undefined;
          db.prepare(
            'INSERT INTO operator_disposal_intents(pod_id,request_key,generation,task_id,request,actor,subject,accepted_at) VALUES (?,?,?,?,?,?,?,?)',
          ).run(
            id,
            request.requestKey,
            request.expectedGeneration,
            task?.task_id ?? null,
            JSON.stringify(request),
            JSON.stringify(actor),
            JSON.stringify({
              id,
              lifecycle_generation: pod.lifecycle_generation,
              status: pod.status,
              container_id: pod.container_id,
              worktree_path: pod.worktree_path,
              branch: pod.branch,
              execution_target: pod.execution_target,
              scope: 'exact-pod-unpublished-resources',
            }),
            new Date().toISOString(),
          );
          if (azureAuthority)
            event(id, request.requestKey, 'azure-selection-v1', azureAuthority.selection);
          return receipt(id, request.requestKey)!;
        })
        .immediate();
    },
  };
}
export type OperatorDisposalRepository = ReturnType<typeof createOperatorDisposalRepository>;
