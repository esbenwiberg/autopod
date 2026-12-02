import { reviewerBudgetRevisionRequestSchema } from '@autopod/shared';
import type { Command } from 'commander';
import type { AutopodClient, ReviewerRun } from '../api/client.js';
import { withJsonOutput } from '../output/json.js';
import { describeValidationOperation } from '../output/validation-operation.js';
import { resolvePodId } from '../utils/id-resolver.js';

function parseTokenCount(value: string): number {
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)))
    throw new Error('Token counts must be non-negative integers.');
  return Number(value);
}

function describe(run: ReviewerRun): string {
  const usage =
    run.inputTokens === null || run.outputTokens === null
      ? run.usageBasis === 'unknown-accepted'
        ? 'usage unknown (accepted)'
        : 'usage unknown'
      : `${run.inputTokens} in / ${run.outputTokens} out`;
  const flags = [
    run.failureKind,
    `cleanup ${run.cleanup}`,
    run.reconciledAt ? `reconciled ${run.reconciledAt}` : null,
  ].filter(Boolean);
  const diagnostic =
    run.operationDiagnostic && describeValidationOperation(run.operationDiagnostic);
  return `${run.requiresReconciliation ? '!' : ' '} ${run.id}  ${run.state}  ${run.runtime}/${run.model}  ${usage}  ${run.createdAt}${flags.length ? `  (${flags.join(', ')})` : ''}${diagnostic ? `\n  ${diagnostic}` : ''}`;
}

function describeBlocker(run: ReviewerRun, id: string): string {
  const inspect = `ap reviewer-runs ${id}`;
  if (run.state === 'preparing' || run.state === 'running')
    return `${run.id}: reviewer is still active. Wait for it to finish, then inspect ${inspect}.`;
  if (run.cleanup === 'pending')
    return `${run.id}: cleanup is still pending. Wait for it to finish, then inspect ${inspect}.`;

  if (run.cleanup === 'uncertain' && !run.containerId && run.allocationAttempted !== false)
    return `${run.id}: resource cleanup unknown; no resource ID or authoritative allocation settlement. Supported reconciliation cannot confirm cleanup for this run.`;

  if (
    run.executionTarget === 'local' &&
    run.cleanup === 'uncertain' &&
    (run.bridgeCreateState == null || run.bridgeCreateState === 'outstanding')
  )
    return `${run.id}: Docker bridge creation is not confirmed settled. A missing network does not prove cleanup; inspect ${inspect} before taking further action.`;

  const action = `${inspect} --reconcile ${run.id} --note "<reason>"`;
  const cleanup = run.cleanup === 'uncertain' ? 'Reviewer cleanup is unconfirmed. ' : '';
  const usage =
    run.state === 'uncertain' && !run.reconciledAt
      ? '\n  If known, supply both --input-tokens and --output-tokens; omitting counts accepts unknown usage, not zero usage.'
      : '';
  return `${run.id}: ${cleanup}Reconcile this run with:\n  ${action}${usage}`;
}

export function registerReviewerRunsCommand(
  program: Command,
  getClient: () => AutopodClient,
): void {
  program
    .command('reviewer-budget <pod>')
    .description(
      'Inspect or explicitly increase a finite reviewer admission ceiling; preserve cumulative usage',
    )
    .option('--apply', 'Record a human-approved increase; never starts review')
    .option('--limit <n>', 'New finite reviewer token ceiling')
    .option('--request-id <id>', 'Stable idempotent approval request ID')
    .option('--generation <n>', 'Exact inspected lifecycle generation')
    .option('--expected-limit <n>', 'Exact inspected effective reviewer ceiling')
    .option('--evidence-hash <sha256>', 'Exact inspected reviewer usage evidence')
    .option('--reason <text>', 'Reason for this spending increase')
    .option('--ack-usage-retained', 'Acknowledge all existing usage and other limits remain')
    .option('--json', 'Output JSON')
    .action(
      async (
        pod: string,
        opts: {
          apply?: boolean;
          limit?: string;
          requestId?: string;
          generation?: string;
          expectedLimit?: string;
          evidenceHash?: string;
          reason?: string;
          ackUsageRetained?: boolean;
          json?: boolean;
        },
      ) => {
        const client = getClient();
        if (
          !opts.apply &&
          (opts.limit ||
            opts.requestId ||
            opts.generation ||
            opts.expectedLimit ||
            opts.evidenceHash ||
            opts.reason ||
            opts.ackUsageRetained)
        )
          throw new Error('Reviewer allowance changes require explicit --apply.');
        const request = opts.apply
          ? reviewerBudgetRevisionRequestSchema.parse({
              requestId: opts.requestId,
              expectedGeneration:
                opts.generation === undefined ? undefined : parseTokenCount(opts.generation),
              expectedLimit:
                opts.expectedLimit === undefined ? undefined : parseTokenCount(opts.expectedLimit),
              expectedEvidenceHash: opts.evidenceHash,
              limit: opts.limit === undefined ? undefined : parseTokenCount(opts.limit),
              reason: opts.reason,
              acknowledgement: opts.ackUsageRetained ? 'increase-only-usage-retained' : undefined,
            })
          : null;
        const id = await resolvePodId(client, pod);
        if (!request) {
          const view = await client.inspectReviewerBudget(id);
          withJsonOutput(opts, view, (v) =>
            console.log(
              `Reviewer tokens recorded: ${v.recordedTokens}; ceiling: ${v.effectiveLimit ?? 'unlimited'}; generation: ${v.generation}; evidence: ${v.evidenceHash}. Inspection does not start review.`,
            ),
          );
        } else {
          const receipt = await client.reviseReviewerBudget(id, request);
          withJsonOutput(opts, receipt, (r) =>
            console.log(
              `Reviewer ceiling increased ${r.previousLimit} -> ${r.limit}; retained ${r.recordedTokens} recorded tokens. Review not started; all other admission holds remain.`,
            ),
          );
        }
      },
    );

  program
    .command('reviewer-runs <pod>')
    .description('List isolated reviewer runs, or reconcile reviewer cleanup or usage')
    .option('--reconcile <run-id>', 'Reconcile cleanup or usage; never starts review')
    .option('--note <text>', 'Why the run is being reconciled (required with --reconcile)')
    .option('--input-tokens <n>', 'Known input tokens, if the provider reports them')
    .option('--output-tokens <n>', 'Known output tokens, if the provider reports them')
    .option('--json', 'Output JSON')
    .action(
      async (
        pod: string,
        opts: {
          reconcile?: string;
          note?: string;
          inputTokens?: string;
          outputTokens?: string;
          json?: boolean;
        },
      ) => {
        const client = getClient();
        const id = await resolvePodId(client, pod);
        if (!opts.reconcile) {
          if (opts.note || opts.inputTokens || opts.outputTokens)
            throw new Error('--note and token counts require --reconcile <run-id>.');
          const runs = await client.listReviewerRuns(id);
          withJsonOutput(opts, runs, (list) => {
            if (list.length === 0) return console.log('No reviewer runs.');
            for (const run of list) console.log(describe(run));
            const blocked = list.filter((run) => run.requiresReconciliation);
            if (blocked.length) {
              console.log('\nReview is blocked:');
              for (const run of blocked) console.log(describeBlocker(run, id));
            }
          });
          return;
        }
        const note = opts.note?.trim();
        if (!note) throw new Error('--note is required with --reconcile.');
        if ((opts.inputTokens === undefined) !== (opts.outputTokens === undefined))
          throw new Error('--input-tokens and --output-tokens must be supplied together.');
        const updated = await client.reconcileReviewerRun(id, opts.reconcile, {
          note,
          ...(opts.inputTokens !== undefined && opts.outputTokens !== undefined
            ? {
                inputTokens: parseTokenCount(opts.inputTokens),
                outputTokens: parseTokenCount(opts.outputTokens),
              }
            : {}),
        });
        withJsonOutput(opts, updated, (run) => {
          console.log(`Reviewer run: ${describe(run)}`);
          console.log(
            'Reconciliation applies only to reviewer cleanup or usage. It is not a review verdict or source proof and does not start checks or coding.',
          );
          console.log(
            `For saved-source checks-only recovery, inspect eligibility (read-only):\n  ap retained-continuation ${id} --json`,
          );
        });
      },
    );
}
