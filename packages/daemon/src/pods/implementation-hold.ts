import { createHash } from 'node:crypto';
import {
  AutopodError,
  type ImplementationHoldReceipt,
  type ImplementationHoldSelection,
  type OperatorActor,
  type Pod,
  type ValidationResult,
} from '@autopod/shared';
import type Database from 'better-sqlite3';
import type { PodRepository } from './pod-repository.js';

export const unrelatedCorrectionHeld =
  'Checks failed. No failed check was attributed to the owner hold. Generic correction cannot exclude the separately held scope, so no worker was started. Original checks and resources are retained.';

export const implementationHoldBlocked = () =>
  new AutopodError(
    'Implementation is held by an owner decision. No new coding turn is authorized for this run. Start a separately scoped and admitted task; original checks and evidence are retained.',
    'IMPLEMENTATION_HELD',
    409,
  );
export const holdTargetChanged = () =>
  new AutopodError(
    'Implementation hold target changed; refresh the question and contract.',
    'HOLD_TARGET_CHANGED',
    409,
  );

export function assertHoldOwner(pod: Pod, actor: OperatorActor): void {
  if (actor.type !== 'human' || !actor.userId || actor.userId !== pod.userId)
    throw new AutopodError(
      'Only the authenticated pod owner may record this disposition.',
      'HOLD_OWNER_REQUIRED',
      403,
    );
}

function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, item) =>
    item && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : a === b ? 0 : 1)))
      : item,
  );
}

export function implementationContractDigest(contract: unknown): string {
  return createHash('sha256').update(canonical(contract)).digest('hex');
}

function holdContract(pod: Pod) {
  if (!Array.isArray(pod.contract?.requiredFacts)) return undefined;
  const facts = pod.contract.requiredFacts.map((fact) => fact?.id);
  if (
    !facts.length ||
    facts.some((id) => typeof id !== 'string' || !id) ||
    new Set(facts).size !== facts.length
  )
    return undefined;
  return {
    contractDigest: implementationContractDigest(pod.contract),
    availableFactIds: facts,
  };
}

export function holdOffer(pod: Pod) {
  const contract = holdContract(pod);
  if (
    pod.status !== 'awaiting_input' ||
    pod.pendingEscalation?.type !== 'ask_human' ||
    !contract ||
    pod.options.agentMode !== 'auto' ||
    pod.options.validate === false ||
    pod.options.validationSuite === 'off' ||
    pod.completionPolicy === 'accept-findings'
  )
    return undefined;
  return {
    version: 1 as const,
    decisionId: pod.pendingEscalation.id,
    generation: pod.lifecycleGeneration,
    ...contract,
  };
}

export function validateHold(pod: Pod, selection: ImplementationHoldSelection): void {
  const offer = holdOffer(pod);
  if (
    !offer ||
    selection.version !== 1 ||
    selection.generation !== offer.generation ||
    selection.decisionId !== offer.decisionId ||
    selection.contractDigest !== offer.contractDigest ||
    !selection.factIds.length ||
    new Set(selection.factIds).size !== selection.factIds.length ||
    selection.factIds.some((id) => !offer.availableFactIds.includes(id))
  )
    throw holdTargetChanged();
}

export function hasImplementationHold(db: Database.Database, podId: string): boolean {
  // Deliberately independent of current generation, parsing or contract validity:
  // resetting lifecycle or damaging the binding must not release a hold.
  return Boolean(
    db
      .prepare(
        'SELECT 1 FROM retained_completion_decisions WHERE pod_id = ? AND implementation_hold IS NOT NULL LIMIT 1',
      )
      .get(podId),
  );
}

export function assertCodingNotHeld(
  repo: Pick<PodRepository, 'completionJournal'>,
  podId: string,
): void {
  if (repo.completionJournal?.hasImplementationHold(podId)) throw implementationHoldBlocked();
}

export function decodeHold(row: {
  implementationHold: string;
  actor: string;
  respondedAt: string;
  response: string;
}): ImplementationHoldReceipt | undefined {
  try {
    const selected = JSON.parse(row.implementationHold) as ImplementationHoldSelection;
    const actor = JSON.parse(row.actor) as OperatorActor;
    if (
      selected.version !== 1 ||
      typeof selected.decisionId !== 'string' ||
      !Number.isInteger(selected.generation) ||
      !/^[a-f0-9]{64}$/.test(selected.contractDigest) ||
      !Array.isArray(selected.factIds) ||
      !selected.factIds.length ||
      selected.factIds.some((id) => typeof id !== 'string') ||
      new Set(selected.factIds).size !== selected.factIds.length ||
      actor.type !== 'human' ||
      !actor.userId
    )
      return undefined;
    return {
      ...selected,
      actor,
      respondedAt: row.respondedAt,
      responseDigest: createHash('sha256').update(row.response).digest('hex'),
    };
  } catch {
    return undefined;
  }
}

export function heldValidationReason(
  repo: Pick<PodRepository, 'completionJournal'>,
  pod: Pod,
  result: ValidationResult,
): string | undefined {
  if (!repo.completionJournal?.hasImplementationHold(pod.id)) return;
  const receipts = repo.completionJournal.implementationHolds(pod.id);
  const contract = holdContract(pod);
  if (
    !receipts ||
    !contract ||
    receipts.some(
      (hold) =>
        hold.generation !== pod.lifecycleGeneration ||
        hold.contractDigest !== contract.contractDigest ||
        hold.actor.type !== 'human' ||
        hold.actor.userId !== pod.userId ||
        hold.factIds.some((id) => !contract.availableFactIds.includes(id)),
    )
  )
    return 'Implementation hold cannot be verified against this run. Reconcile the original decision and retained checks; no coding or delivery was started.';

  const heldIds = new Set(receipts.flatMap((hold) => hold.factIds));
  const facts = result.factValidation?.results ?? [];
  if (
    result.podId !== pod.id ||
    result.attempt !== pod.validationAttempts ||
    facts.some(
      (fact) =>
        heldIds.has(fact.factId) &&
        !pod.contract?.requiredFacts.some(
          (required) =>
            required.id === fact.factId &&
            required.command === fact.command &&
            required.kind === fact.kind,
        ),
    )
  )
    return 'Held fact results cannot be bound to the current validation attempt and frozen contract. Original checks retained; no coding or delivery was started.';
  const failed = facts.filter(
    (fact) => fact.status === 'fail' || (fact.status == null && fact.passed === false),
  );
  const heldFailures = failed.filter((fact) => heldIds.has(fact.factId));
  if (heldFailures.length) {
    const ids = [...new Set(heldFailures.map((fact) => fact.factId))];
    const decisions = receipts
      .filter((hold) => hold.factIds.some((id) => ids.includes(id)))
      .map((hold) => hold.decisionId);
    return `Implementation held by owner · required ${ids.length === 1 ? 'fact' : 'facts'} ${ids.join(', ')} failed (decision ${decisions.join(', ')}). See validation history for all checks and evidence.`;
  }
  if (
    result.overall === 'pass' &&
    [...heldIds].some(
      (id) =>
        !facts.some(
          (fact) =>
            fact.factId === id &&
            (fact.status === 'pass' || (fact.status == null && fact.passed === true)),
        ),
    )
  )
    return 'Held required checks have no passing result. See the original owner decision and validation history; no delivery was started.';
  return undefined;
}
