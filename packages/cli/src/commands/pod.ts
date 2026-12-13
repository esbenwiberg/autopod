import { createHash, randomUUID } from 'node:crypto';
import type {
  AgentActivityEvent,
  CompactPod,
  FirewallDeniedEvent,
  Pod,
  PodStatus,
  RepositoryPreparationEvidence,
  SystemEvent,
  ValidationExecutionRecoveryState,
} from '@autopod/shared';
import {
  AutopodError,
  describeBudgetPause,
  describeDockerNetworkCapacityWait,
  describeExecutionCapacityWait,
  describeTaskBudgetUsage,
  podStatusSchema,
  validationExitUnverified,
  validationFactOperationLabel,
  WORKSPACE_PRESERVATION_FAILED,
} from '@autopod/shared';
import chalk from 'chalk';
import type { Command } from 'commander';
import type { AutopodClient } from '../api/client.js';
import { saveLaunchReceipt } from '../config/launch-store.js';
import { formatDurationFromDates, formatStatus } from '../output/colors.js';
import { withJsonOutput } from '../output/json.js';
import { formatPodProfile } from '../output/pod-profile.js';
import { withSpinner } from '../output/spinner.js';
import { type ColumnDef, renderTable } from '../output/table.js';
import { describeValidationOperation } from '../output/validation-operation.js';
import { formatToolUse } from '../utils/formatToolUse.js';
import { resolvePodId } from '../utils/id-resolver.js';
import { followLogs } from '../utils/log-follow.js';
import { registerRewriteAbandonmentCommand } from './approval-rewrite-abandonment.js';
import { registerApprovalRewriteRepairCommand } from './approval-rewrite-repair.js';
import { registerArtifactChecksRecoveryCommand } from './artifact-checks-recovery.js';
import { budgetContinuedMessage, registerBudgetCommand } from './budget.js';
import { registerGoalCommands } from './goal.js';
import { registerInfrastructureRecoveryCommand } from './infrastructure-recovery.js';
import { registerLaunchCommand } from './launch.js';
import {
  type GuardFlags,
  registerOperatorTargetCommand,
  runGuardedOperatorAction,
} from './operator-target.js';
import { registerRepairContinuationCommand } from './repair-continuation.js';
import { registerRetainedContinuationCommand } from './retained-continuation.js';
import { registerRetainedFinalizationCommand } from './retained-finalization.js';
import { registerReviewerRunsCommand } from './reviewer-runs.js';
import { registerSavedHostChecksCommand } from './saved-host-checks.js';
import { registerSourceRecoveryCommand } from './source-recovery.js';

const podColumns: ColumnDef<Pod>[] = [
  { header: 'ID', formatter: (s) => s.id.slice(0, 8), width: 10 },
  { header: 'Profile', formatter: formatPodProfile, width: 24 },
  { header: 'Status', formatter: (s) => formatStatus(s.status), width: 18 },
  { header: 'Suite', formatter: (s) => s.options?.validationSuite ?? 'full', width: 16 },
  { header: 'Task', formatter: (s) => truncate(s.task, 40), width: 42 },
  {
    header: 'Duration',
    formatter: (s) => formatDurationFromDates(s.startedAt, s.completedAt),
    width: 10,
  },
  { header: 'Files', formatter: (s) => String(s.filesChanged), width: 7 },
];

const compactPodColumns: ColumnDef<CompactPod>[] = [
  { header: 'ID', formatter: (pod) => pod.id.slice(0, 8), width: 10 },
  { header: 'Profile', formatter: formatPodProfile, width: 24 },
  { header: 'Status', formatter: (pod) => formatStatus(pod.status), width: 18 },
  { header: 'Title', formatter: (pod) => truncate(pod.title, 40), width: 42 },
  {
    header: 'Duration',
    formatter: (pod) => formatDurationFromDates(pod.startedAt, pod.completedAt),
    width: 10,
  },
];

function truncate(str: string, max: number): string {
  if (str.length <= max) return str;
  return `${str.slice(0, max - 1)}…`;
}

const DURATION_SHORTHAND = /^(\d+)([dw])$/i;
const SUPPORTED_POD_STATUSES = podStatusSchema.options;

function parseIsoDateTime(value: string): Date | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:T|$)/.exec(value);
  if (!match) return null;
  const year = Number.parseInt(match[1] ?? '', 10);
  const month = Number.parseInt(match[2] ?? '', 10);
  const day = Number.parseInt(match[3] ?? '', 10);
  const calendarDate = new Date(Date.UTC(year, month - 1, day));
  if (
    calendarDate.getUTCFullYear() !== year ||
    calendarDate.getUTCMonth() !== month - 1 ||
    calendarDate.getUTCDate() !== day
  ) {
    return null;
  }
  const timestamp = new Date(value);
  return Number.isNaN(timestamp.getTime()) ? null : timestamp;
}

function parseSince(value: string): string {
  const shorthand = DURATION_SHORTHAND.exec(value);
  if (shorthand) {
    const amount = Number.parseInt(shorthand[1] ?? '', 10);
    const unit = shorthand[2]?.toLowerCase();
    const milliseconds =
      unit === 'w' ? amount * 7 * 24 * 60 * 60 * 1000 : amount * 24 * 60 * 60 * 1000;
    return new Date(Date.now() - milliseconds).toISOString();
  }

  const timestamp = parseIsoDateTime(value);
  if (!timestamp) {
    throw new Error('since must be a duration like 7d or 2w, or an ISO date/time');
  }
  return timestamp.toISOString();
}

function validatePodStatuses(status?: string): void {
  const invalidStatus = status
    ?.split(',')
    .find((value) => !podStatusSchema.safeParse(value).success);
  if (invalidStatus !== undefined) {
    throw new Error(
      `Unsupported pod status: ${invalidStatus}. Supported statuses: ${SUPPORTED_POD_STATUSES.join(', ')}`,
    );
  }
}

function formatReadinessLine(pod: Pod): string {
  if (!pod.readinessReview) {
    return 'Readiness: pending/unavailable';
  }
  return `Readiness: ${pod.readinessReview.status} - ${pod.readinessReview.summary}`;
}

function printApproveAllResult(result: {
  approved: string[];
  skipped?: Array<{ podId: string; status: string; reason: string }>;
}): void {
  const skipped = result.skipped ?? [];
  if (result.approved.length === 0 && skipped.length === 0) {
    console.log(chalk.dim('No validated pods to approve.'));
  } else if (result.approved.length === 1) {
    console.log(chalk.green(`Approved: ${result.approved[0]}`));
  } else if (result.approved.length === 0) {
    console.log(chalk.dim('Approved: none'));
  } else {
    console.log(chalk.green(`Approved: ${result.approved.join(', ')}`));
  }

  if (skipped.length === 0) {
    return;
  }

  console.log('Skipped:');
  for (const skippedPod of skipped) {
    console.log(`  ${skippedPod.podId} ${skippedPod.status} - ${skippedPod.reason}`);
  }
}

function formatSeconds(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return 'unmeasured';
  return ms < 10_000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms / 1000)}s`;
}

/** Repository preparation status, per-stage timing, cache signals and reuse decision (#644). */
export function printRepositoryPreparation(
  preparation: RepositoryPreparationEvidence | undefined,
): void {
  if (!preparation || preparation.status === 'not-configured') return;
  const timing = preparation.timing;
  console.log(
    `Repository preparation ${preparation.status}${timing ? ` in ${formatSeconds(timing.totalMs)} (command ${formatSeconds(timing.commandMs)}; probes ${formatSeconds(timing.sourceProbeMs)}${timing.preflightMs !== undefined ? `; preflight ${formatSeconds(timing.preflightMs)}` : ''})` : ''}`,
  );
  if (preparation.reuse)
    console.log(
      `  Reuse: ${preparation.reuse.decision} — ${preparation.reuse.reason}${preparation.reuse.restoreMs !== undefined ? ` (restored ${preparation.reuse.restoredArchives ?? 0} archives, ${Math.round((preparation.reuse.restoredBytes ?? 0) / 1048576)} MiB in ${formatSeconds(preparation.reuse.restoreMs)})` : ''}`,
    );
  if (timing?.stageTiming === 'unavailable' && timing.stages.length)
    console.log('  Stage timing unavailable');
  for (const stage of timing?.stages ?? [])
    console.log(
      `  [${stage.index}] ${stage.label}: ${stage.status}${stage.durationMs !== null ? ` ${formatSeconds(stage.durationMs)}` : ''}`,
    );
  const signals = preparation.cache?.signals.filter((signal) => signal.state !== 'unknown') ?? [];
  if (signals.length)
    console.log(`  Caches before: ${signals.map((s) => `${s.name} ${s.state}`).join(', ')}`);
}

export function registerPodCommands(program: Command, getClient: () => AutopodClient): void {
  registerOperatorTargetCommand(program, getClient);
  registerGoalCommands(program, getClient);
  registerBudgetCommand(program, getClient);
  registerReviewerRunsCommand(program, getClient);
  registerSourceRecoveryCommand(program, getClient);
  registerRetainedContinuationCommand(program, getClient);
  registerSavedHostChecksCommand(program, getClient);
  registerRepairContinuationCommand(program, getClient);
  registerInfrastructureRecoveryCommand(program, getClient);
  registerArtifactChecksRecoveryCommand(program, getClient);
  registerApprovalRewriteRepairCommand(program, getClient);
  registerRewriteAbandonmentCommand(program, getClient);
  registerRetainedFinalizationCommand(program, getClient);
  program
    .command('execution-provenance <id>')
    .description('Inspect recorded runtime, image, build, resource and command preflight evidence')
    .option('--json', 'Output JSON')
    .action(async (id: string, opts: { json?: boolean }) => {
      const client = getClient();
      const data = await client.getExecutionProvenance(await resolvePodId(client, id));
      withJsonOutput(opts, data, ({ latest }) => {
        if (!latest) {
          console.log('Execution provenance unavailable for this execution.');
          return;
        }
        console.log(
          `${latest.purpose ?? 'coding'} preflight ${latest.status} at ${latest.checkedAt}; execution ${latest.executionId}, generation ${latest.generation}`,
        );
        console.log(
          `${latest.subject === 'reviewer' ? 'Reviewer' : 'Configured worker'}: ${latest.surface === 'provider-api' ? `Provider API; dispatch model ${latest.dispatchModel}` : `${latest.surface === 'host-cli' ? 'Host ' : ''}${latest.runtime} CLI ${latest.cliVersion ?? 'unverified'}`}; model ${latest.model}`,
        );
        if (latest.surface === 'host-cli')
          console.log(`Executable: ${latest.cliPath ?? 'unverified'}`);
        console.log(
          `Provider ${latest.providerId ?? 'unverified'}; account ${latest.providerAccountId ?? 'not recorded'}`,
        );
        console.log(
          `Daemon ${latest.release.commitSha ?? 'unverified'}${latest.release.dirty ? ' (modified source)' : ''}; image ${latest.surface === 'provider-api' || latest.surface === 'host-cli' ? 'not applicable' : (latest.imageDigest ?? 'unverified')}`,
        );
        console.log(
          `Contract ${latest.contractHash}; validation implementation ${latest.validationImplementationHash ?? 'unverified'}`,
        );
        console.log(
          `Memory ${latest.capabilities.memoryLimitBytes ?? 'unverified'} bytes; CPU ${latest.capabilities.cpuLimit ?? 'unverified'}`,
        );
        for (const command of latest.commands.requirements)
          console.log(
            `${command.source}: ${command.executable} ${command.available === null ? 'unverified' : command.available ? 'available' : 'missing'}`,
          );
        printRepositoryPreparation(latest.repositoryPreparation);
        for (const diagnostic of latest.diagnostics)
          console.log(`${diagnostic.code}: ${diagnostic.detail}`);
      });
    });
  program
    .command('rerun <id>')
    .description(
      'Create an intentional distinct task using the prior request; all preflight gates still apply',
    )
    .requiredOption('--reason <reason>', 'Human reason for intentionally repeating this work')
    .requiredOption('--request-key <key>', 'Stable key; reuse after a lost response')
    .option('--json', 'Output JSON')
    .action(async (id: string, opts: { reason: string; requestKey: string; json?: boolean }) => {
      const client = getClient();
      const source = await resolvePodId(client, id);
      if (!opts.reason.trim()) throw new Error('Intentional rerun requires a human reason');
      const template = await client.getRerunTemplate(source);
      // The daemon keeps the requested output branch unless another unfinished pod holds it.
      const requestedBranch = await client
        .getPodLaunchConfiguration(source)
        .then((config) => config.work?.branch)
        .catch(() => undefined);
      const request = {
        ...template,
        requestId: opts.requestKey,
        work: {
          ...template.work,
          intentionalRerun: {
            ofPodId: source,
            reason: opts.reason.trim(),
            requestKey: opts.requestKey,
          },
        },
      };
      const receipt = saveLaunchReceipt(request);
      console.error(
        `Rerun request saved: ${receipt}. Retry with ap run --config ${JSON.stringify(receipt)}`,
      );
      const pod = await client.launchPod(request);
      withJsonOutput(opts, pod, (value) => {
        console.log(
          `Distinct task ${value.id}: ${value.status} on branch ${value.branch}. Inspect dispatch-preflight and status for the outcome.`,
        );
        if (requestedBranch && value.branch !== requestedBranch)
          console.log(
            `Requested branch '${requestedBranch}' is in use by another unfinished pod (or is the base branch); the rerun uses '${value.branch}'.`,
          );
      });
    });
  program
    .command('dispatch-preflight <id>')
    .description('Inspect fresh base, equivalent work, and intentional rerun evidence')
    .option('--json', 'Output JSON')
    .action(async (id: string, opts: { json?: boolean }) => {
      const client = getClient();
      const state = await client.getDispatchPreflight(await resolvePodId(client, id));
      withJsonOutput(opts, state, ({ latest }) => {
        if (!latest) {
          console.log('Dispatch preflight not recorded for this execution.');
          return;
        }
        console.log(
          `${latest.status}: ${latest.repository} ${latest.baseBranch} @ ${latest.baseCommitSha}`,
        );
        console.log(`Execution ${latest.executionId}; checked ${latest.checkedAt}`);
        for (const conflict of latest.conflicts)
          console.log(
            `${conflict.podId}: ${conflict.status} (${conflict.evidence})${
              conflict.assessment
                ? ` — ${conflict.assessment.classification}: ${conflict.assessment.reasons.join(', ')}`
                : ''
            }`,
          );
        if (latest.rerun)
          console.log(`Intentional rerun of ${latest.rerun.ofPodId}: ${latest.rerun.reason}`);
      });
    });
  program
    .command('retry-state <id>')
    .description('Inspect task-wide stage admissions and retry authorizations')
    .option(
      '--stage <stage>',
      'validation, sandbox_startup, codex_interruption or worker',
      'validation',
    )
    .option('--json', 'Output JSON')
    .action(async (id: string, opts: { json?: boolean; stage: string }) => {
      if (
        opts.stage !== 'validation' &&
        opts.stage !== 'sandbox_startup' &&
        opts.stage !== 'codex_interruption' &&
        opts.stage !== 'worker'
      )
        throw new Error('Stage must be validation, sandbox_startup, codex_interruption or worker');
      const client = getClient();
      const resolved = await resolvePodId(client, id);
      const state = await client.getRetryState(resolved, opts.stage);
      withJsonOutput(opts, state, (value) => {
        console.log(
          `Task ${value.taskId}: ${value.executedCount} executed / ${value.admissionCount} admitted ${value.stage === 'codex_interruption' ? 'Codex interruption recoveries' : value.stage === 'sandbox_startup' ? 'sandbox startups' : value.stage === 'worker' ? 'worker runs' : 'validations'}`,
        );
        if (value.stage === 'worker')
          console.log(
            'Repeated worker failures with unknown causes or rejected authentication require a recorded human authorization. Classified throttling and provider outages use the persisted task allowance and cooldown. Worker elapsed time overlaps phase measurements; usage is not counted again.',
          );
        if (value.stage === 'worker' && value.latest?.providerRetryNotBefore)
          console.log(`Provider retry not before: ${value.latest.providerRetryNotBefore}`);
        if (value.stage === 'codex_interruption')
          console.log(
            'One automatic inner recovery per logical task; further recoveries require recorded human authorization. These durations overlap the enclosing agent run; usage is not counted again.',
          );
        console.log(
          `${value.stage === 'codex_interruption' ? '' : `${value.transientRetryCount}/${value.backoffsMs?.length ?? 0} ${value.stage === 'worker' ? 'transient retry admissions' : 'automatic transient retries'}; `}${value.measuredDurationMs === null ? 'Measured duration unavailable' : `${value.measuredDurationMs} ms measured`}; ${value.interruptedCount} interrupted with unknown duration`,
        );
        console.log(
          value.durationEvidence
            ? `${value.durationEvidence.measuredRecordCount} measured records; ${value.durationEvidence.unavailableRecordCount} records without duration; ${value.durationEvidence.pendingRecordCount} pending. Stage durations can overlap; do not add them.`
            : 'Duration coverage unavailable from this daemon. Stage durations can overlap; do not add them.',
        );
        console.log(
          `Latest outcome: ${value.latest?.outcome ?? 'none'}; telemetry: ${value.telemetry}`,
        );
        for (const grant of value.authorizations)
          console.log(
            `${grant.id}: ${grant.usedByAttemptId ? 'consumed' : `recorded for failure ${grant.failureId}`} — ${grant.reason}`,
          );
      });
    });
  program
    .command('authorize-retry <id>')
    .description('Record one human retry authorization; Resume is a separate action')
    .requiredOption('--reason <text>', 'Reason for repeating the failed stage')
    .requiredOption('--request-key <key>', 'Stable key; reuse after an uncertain response')
    .option(
      '--stage <stage>',
      'validation, sandbox_startup, codex_interruption or worker',
      'validation',
    )
    .option('--rewrite-repair <id>', 'Bind validation retry to this prepared rewrite repair only')
    .option('--candidate-head <sha>', 'Exact repair commit for targeted retry permission')
    .option('--candidate-tree <sha>', 'Exact repair tree for targeted retry permission')
    .option('--json', 'Output JSON')
    .action(
      async (
        id: string,
        opts: {
          reason: string;
          requestKey: string;
          json?: boolean;
          stage: string;
          rewriteRepair?: string;
          candidateHead?: string;
          candidateTree?: string;
        },
      ) => {
        if (
          opts.stage !== 'validation' &&
          opts.stage !== 'sandbox_startup' &&
          opts.stage !== 'codex_interruption' &&
          opts.stage !== 'worker'
        )
          throw new Error(
            'Stage must be validation, sandbox_startup, codex_interruption or worker',
          );
        const repair =
          opts.rewriteRepair !== undefined ||
          opts.candidateHead !== undefined ||
          opts.candidateTree !== undefined;
        if (
          repair &&
          (opts.stage !== 'validation' ||
            !opts.rewriteRepair ||
            !/^[a-zA-Z0-9-]{1,64}$/.test(opts.rewriteRepair) ||
            !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(opts.candidateHead ?? '') ||
            !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(opts.candidateTree ?? ''))
        )
          throw new Error(
            'Targeted rewrite retry requires validation stage, --rewrite-repair, --candidate-head and --candidate-tree.',
          );
        const client = getClient();
        const resolved = await resolvePodId(client, id);
        const grant = await client.authorizeRetry(
          resolved,
          opts.requestKey,
          opts.reason,
          opts.stage,
          repair
            ? {
                recoveryId: opts.rewriteRepair as string,
                candidateHead: opts.candidateHead as string,
                candidateTree: opts.candidateTree as string,
              }
            : undefined,
        );
        withJsonOutput(opts, grant, (value) =>
          console.log(
            repair
              ? `Recorded ${value.id} for the exact repair candidate. Use approval-rewrite-repair --check; Resume/Rework remains blocked.`
              : `Recorded ${value.id}. Run ap ${opts.stage === 'worker' ? 'rework' : 'resume'} ${resolved} to request execution; normal lifecycle and binding checks still apply.`,
          ),
        );
      },
    );
  program
    .command('rework <id>')
    .description(
      'Request agent rework from preserved work; recorded retry permission and binding checks still apply',
    )
    .option('--json', 'Output JSON')
    .action(async (id: string, opts: { json?: boolean }) => {
      const client = getClient();
      await client.triggerValidation(await resolvePodId(client, id));
      withJsonOutput(opts, { ok: true, requested: 'rework' }, () =>
        console.log('Rework requested. Inspect status and retry-state for execution outcome.'),
      );
    });
  program
    .command('reconcile-validation <id>')
    .description(
      'Inspect validation ownership and why unsupported destructive recovery remains blocked',
    )
    .option('--apply', 'Request exact-result reconciliation; unsupported recovery is refused')
    .option('--generation <number>', 'Expected lifecycle generation')
    .option('--result-hash <sha256>', 'Expected exact validation result hash')
    .option('--reason <text>', 'Meaningful human reason (10–4000 characters)')
    .option('--json', 'Output JSON')
    .action(
      async (
        id: string,
        opts: {
          apply?: boolean;
          generation?: string;
          resultHash?: string;
          reason?: string;
          json?: boolean;
        },
      ) => {
        const client = getClient();
        const podId = await resolvePodId(client, id);
        if (!opts.apply && (opts.generation || opts.resultHash || opts.reason))
          throw new Error('Mutation fields require --apply; omit them for read-only inspection.');
        let state: ValidationExecutionRecoveryState;
        if (opts.apply) {
          if (!opts.generation || !opts.resultHash || !opts.reason)
            throw new Error(
              '--apply requires --generation, --result-hash and --reason from inspection.',
            );
          state = await client.reconcileValidationExecution(podId, {
            expectedGeneration: Number(opts.generation),
            expectedResultHash: opts.resultHash,
            reason: opts.reason,
          });
        } else state = await client.getValidationExecutionRecovery(podId);
        withJsonOutput(opts, state, (value) => {
          console.log(JSON.stringify(value, null, 2));
          console.log(
            `No retry was requested. Unsupported destructive recovery remains blocked; retain original resources and reports. Inspect ap retry-state ${podId} for separate retry limits.`,
          );
        });
      },
    );
  program
    .command('checkpoint-recovery <id>')
    .description(
      'Inspect retained-checkpoint recovery; --apply selects exact saved Git source for fresh checks, retaining the original',
    )
    .option(
      '--apply',
      'Quarantine original evidence and queue fresh checks only; never a worker, publication or merge',
    )
    .option('--request-id <id>', 'Stable recovery request ID; reuse it to observe a lost response')
    .option('--generation <number>', 'Expected original lifecycle generation')
    .option('--result-hash <sha256>', 'Expected exact stored validation result hash')
    .option('--head <sha>', 'Exact retained host checkpoint commit, not a branch name')
    .option(
      '--reason <text>',
      'Human selection reason, explicitly accepting a known checkpoint rather than final sandbox content',
    )
    .option('--json', 'Output JSON')
    .action(
      async (
        id: string,
        opts: {
          apply?: boolean;
          requestId?: string;
          generation?: string;
          resultHash?: string;
          head?: string;
          reason?: string;
          json?: boolean;
        },
      ) => {
        const mutation =
          opts.requestId || opts.generation || opts.resultHash || opts.head || opts.reason;
        if (!opts.apply && mutation)
          throw new Error('Mutation fields require --apply; omit them for read-only inspection.');
        if (
          opts.apply &&
          (!opts.requestId || !opts.generation || !opts.resultHash || !opts.head || !opts.reason)
        )
          throw new Error(
            '--apply requires --request-id, --generation, --result-hash, --head and --reason.',
          );
        const client = getClient();
        const podId = await resolvePodId(client, id);
        const state = opts.apply
          ? await client.recoverCheckpoint(podId, {
              id: opts.requestId as string,
              expectedGeneration: Number(opts.generation),
              expectedResultHash: opts.resultHash as string,
              checkpointHead: opts.head as string,
              reason: opts.reason as string,
            })
          : await client.getCheckpointRecoveries(podId);
        withJsonOutput(opts, state, (value) => {
          console.log(JSON.stringify(value, null, 2));
          console.log(
            'An accepted selection is not successful validation. Inspect the durable operation and pod activity. Original evidence remains retained; approval and delivery are separate.',
          );
        });
      },
    );
  program
    .command('validation-recovery-budget <id>')
    .description(
      'Authorize one finite recovery test budget without changing frozen configuration or retry permissions',
    )
    .requiredOption('--seconds <number>', 'Finite test timeout, in seconds (1–3600)')
    .requiredOption('--generation <number>', 'Expected lifecycle generation')
    .requiredOption(
      '--result-hash <sha256>',
      'Expected exact failed result hash from reconcile-validation inspection',
    )
    .requiredOption('--reason <text>', 'Meaningful human reason')
    .option('--json', 'Output JSON')
    .action(
      async (
        id: string,
        opts: {
          seconds: string;
          generation: string;
          resultHash: string;
          reason: string;
          json?: boolean;
        },
      ) => {
        const client = getClient();
        const podId = await resolvePodId(client, id);
        const result = await client.authorizeValidationRecoveryBudget(podId, {
          expectedGeneration: Number(opts.generation),
          expectedResultHash: opts.resultHash,
          reason: opts.reason,
          testTimeoutSeconds: Number(opts.seconds),
        });
        withJsonOutput(opts, result, (value) => console.log(JSON.stringify(value, null, 2)));
      },
    );
  program
    .command('reconcile-termination <id>')
    .description(
      'Inspect unsettled worker ownership; --run and --reason reconcile confirmed deletion',
    )
    .option('--run <id>', 'Exact recorded run ID; required with --reason')
    .option('--reason <text>', 'Human reason for reconciliation (10–4000 characters)')
    .option('--json', 'Output JSON')
    .action(async (id: string, opts: { run?: string; reason?: string; json?: boolean }) => {
      if (Boolean(opts.run) !== Boolean(opts.reason))
        throw new Error('Apply requires both --run and --reason; omit both to inspect.');
      const client = getClient();
      const podId = await resolvePodId(client, id);
      if (opts.run && opts.reason) {
        const receipt = await client.reconcileTermination(podId, opts.run, opts.reason);
        withJsonOutput(opts, receipt, (value) => {
          console.log(`Reconciled run ${value.runId}: recorded sandbox confirmed deleted.`);
          console.log('Exit code remains unknown. No worker started or retry permission granted.');
          console.log(
            `Inspect ap retry-state ${podId} --stage worker before requesting ap rework ${podId}.`,
          );
        });
      } else {
        const state = await client.getTerminationReconciliations(podId);
        withJsonOutput(opts, state, (value) => {
          for (const run of value.pending)
            console.log(
              `${run.runId}: owner ${run.podId}, generation ${run.generation}, sandbox ${run.resource?.containerId ?? 'ownership unavailable'}`,
            );
          if (!value.pending.length) console.log('No unresolved termination claims.');
          for (const receipt of value.receipts)
            console.log(
              `Reconciled ${receipt.runId} for ${receipt.podId} at ${receipt.reconciledAt}: ${receipt.reason}`,
            );
          if (value.pending.length)
            console.log(
              'To reconcile, use the owner pod ID with --run <run-id> --reason <human-reason>. Only backend-confirmed deletion is accepted.',
            );
        });
      }
    });
  program
    .command('resume <id>')
    .description(
      'Resume artifact collection, delivery or validation using the existing task budget and provider binding; approves a token-budget pause',
    )
    .option('--json', 'Output JSON')
    .action(async (id: string, opts: { json?: boolean }) => {
      const client = getClient();
      const resolvedId = await resolvePodId(client, id);
      const result = await client.resumePod(resolvedId);
      withJsonOutput(opts, result, (value) =>
        console.log(
          value.action === 'continue-budget'
            ? budgetContinuedMessage(resolvedId)
            : `Resume requested: ${value.action}. Inspect status and retry-state for execution outcome.`,
        ),
      );
    });
  registerLaunchCommand(program, getClient);

  registerLaunchCommand(program, getClient, undefined, { name: 'start' });

  // ap stats
  program
    .command('stats')
    .description('Show pod counts grouped by status')
    .option('-p, --profile <profile>', 'Filter by profile')
    .option('--json', 'Output as JSON')
    .action(async (opts: { profile?: string; json?: boolean }) => {
      const client = getClient();
      const stats = await withSpinner('Fetching stats...', () =>
        client.getSessionStats({ profile: opts.profile }),
      );

      withJsonOutput(opts, stats, (data) => {
        console.log(chalk.bold(`Total: ${data.total}`));
        const entries = Object.entries(data.byStatus).filter(([, count]) => count > 0);
        if (entries.length === 0 && !data.executionClosed) {
          console.log(chalk.dim('No pods.'));
          return;
        }
        for (const [status, count] of entries) {
          console.log(`  ${formatStatus(status as PodStatus)}  ${count}`);
        }
        if (data.executionClosed)
          console.log(`  Execution closed (cleanup pending)  ${data.executionClosed}`);
      });
    });

  // Hidden compatibility stubs refuse locally, including against pre-retirement daemons.
  for (const name of ['archive', 'archive-handled-elsewhere']) {
    program
      .command(`${name} <id>`, { hidden: true })
      .allowUnknownOption()
      .allowExcessArguments()
      .action(() => {
        throw new Error(
          'Creating new fleet archives is retired. Use ap cleanup-retained <id> to inspect eligible cleanup, or ap ls --archived to find existing archives.',
        );
      });
  }

  program
    .command('unarchive <id>')
    .description('Restore fleet visibility only; do not resume execution')
    .option('--json', 'Output as JSON')
    .action(async (id: string, opts: { json?: boolean }) => {
      const value = await getClient().unarchivePod(id);
      withJsonOutput(opts, value, () =>
        console.log(`${id} restored to fleet. Execution unchanged.`),
      );
    });

  // ap ls
  program
    .command('ls')
    .description('List pods')
    .option('-s, --status <status>', 'Filter by status')
    .option('-p, --profile <profile>', 'Filter by profile')
    .option('--since <duration>', 'Filter by created time (for example: 7d, 2w, or ISO timestamp)')
    .option('-l, --limit <number>', 'Limit the number of newest pods', (value) => {
      if (!/^[1-9]\d*$/.test(value)) throw new Error('limit must be a positive integer');
      return Number.parseInt(value, 10);
    })
    .option('--compact', 'Return compact pod records (best used with --json)')
    .option('--archived', 'Show only pods explicitly archived from the fleet')
    .option('--include-archived', 'Include pods archived from the fleet')
    .option('--json', 'Output as JSON')
    .action(
      async (opts: {
        status?: string;
        profile?: string;
        limit?: number;
        since?: string;
        compact?: boolean;
        archived?: boolean;
        includeArchived?: boolean;
        json?: boolean;
      }) => {
        validatePodStatuses(opts.status);
        const since = opts.since === undefined ? undefined : parseSince(opts.since);
        const client = getClient();
        const filters = {
          status: opts.status,
          profile: opts.profile,
          limit: opts.limit,
          since,
          ...(opts.archived
            ? { archive: 'only' as const }
            : opts.includeArchived
              ? { archive: 'include' as const }
              : {}),
        };
        if (opts.compact) {
          const pods = await withSpinner('Fetching pods...', () =>
            client.listSessions({ ...filters, compact: true }),
          );
          withJsonOutput(opts, pods, (data) => {
            if (data.length === 0) {
              console.log(chalk.dim('No pods found.'));
              return;
            }
            console.log(renderTable(data, compactPodColumns));
            for (const pod of data)
              for (const diagnostic of pod.recordDiagnostics ?? [])
                console.log(
                  chalk.yellow(
                    `${pod.id}: Evidence unavailable in this view: ${diagnostic.field} (${diagnostic.code})`,
                  ),
                );
          });
          return;
        }

        const pods = await withSpinner('Fetching pods...', () => client.listSessions(filters));

        withJsonOutput(opts, pods, (data) => {
          if (data.length === 0) {
            console.log(chalk.dim('No pods found.'));
            return;
          }
          console.log(renderTable(data, podColumns));
        });
      },
    );

  // Exact IDs also address retained accounting after a pod leaves the live list.
  program
    .command('cost <id>')
    .description('Read recorded cost by exact pod ID, including deleted pods with retained history')
    .option('--json', 'Output as JSON')
    .action(async (id: string, opts: { json?: boolean }) => {
      const value = await getClient().getPodCost(id);
      withJsonOutput(opts, value, (cost) => {
        console.log(`Pod ${cost.podId} stored cost subtotal: $${cost.totalCostUsd.toFixed(4)}`);
        console.log(`Recorded tokens: ${cost.inputTokens + cost.outputTokens}`);
        console.log('Billing unverified; stored amounts can include estimates.');
        for (const segment of cost.segments)
          console.log(`${segment.label}: $${segment.costUsd.toFixed(4)} (${segment.attribution})`);
        if (cost.costEvidence) {
          for (const item of cost.costEvidence.diagnostics)
            console.log(`${item.podId}: ${item.message}`);
          if (cost.costEvidence.omittedDiagnosticCount > 0)
            console.log(
              `${cost.costEvidence.omittedDiagnosticCount} additional cost diagnostics omitted.`,
            );
        } else console.log('Cost provenance unavailable.');
        if (cost.taskExecution) {
          console.log(
            `Logical task: ${cost.taskExecution.taskId} (${cost.taskExecution.podCount} pods)`,
          );
          console.log(
            `Stored task cost subtotal: $${cost.taskExecution.recordedCostUsd.toFixed(4)}`,
          );
          for (const diagnostic of cost.taskExecution.diagnostics) console.log(diagnostic);
        } else console.log('Task accounting unavailable.');
      });
    });

  // ap status
  async function statusAction(id: string, opts: { json?: boolean }): Promise<void> {
    const client = getClient();
    const resolvedId = await resolvePodId(client, id);
    const pod = await client.getSession(resolvedId);

    const taskExecution = await client.getTaskExecution(resolvedId).catch(() => null);
    withJsonOutput(opts, { ...pod, taskExecution }, (s) => {
      console.log(chalk.bold.cyan(`Pod ${s.id}`));
      console.log(chalk.dim('─'.repeat(50)));
      console.log(`${chalk.bold('Profile:')}      ${formatPodProfile(s)}`);
      if (s.profileDisplay?.id)
        console.log(`${chalk.bold('Profile ID:')}   ${s.profileDisplay.id}`);
      console.log(`${chalk.bold('Status:')}       ${formatStatus(s.status)}`);
      if (s.status === 'paused' && s.pauseReason === 'budget')
        console.log(chalk.yellow(describeBudgetPause(s.id, s.taskExecution)));
      if (s.status === 'queued' && s.infrastructureFailure?.source === 'execution-capacity')
        console.log(chalk.yellow(describeExecutionCapacityWait(s.infrastructureFailure)));
      if (
        s.status === 'queued' &&
        s.infrastructureFailure?.source === 'docker-network' &&
        s.infrastructureFailure.lifecycleGeneration === s.lifecycleGeneration
      )
        console.log(chalk.yellow(describeDockerNetworkCapacityWait(s.infrastructureFailure)));
      if (s.fleetArchivedAt)
        console.log(
          `Fleet archived: ${s.fleetArchivedAt}. Resources retained; execution unchanged.`,
        );
      if (s.completionPolicy === 'accept-findings') {
        console.log('Native validation: Not required for this research task');
        console.log('Acceptance acknowledges findings, not a fix or implementation permission.');
        if (s.researchFindings) {
          const evidence = s.researchFindings;
          console.log(evidence.summary.actualSummary);
          console.log(`Reports: ap files ${s.id}`);
          console.log(
            evidence.acceptance
              ? `Accepted at ${evidence.acceptance.acceptedAt}`
              : `Accept: ap accept-findings ${s.id} --generation ${evidence.generation} --cycle ${evidence.cycle} --evidence-hash ${evidence.evidenceHash}`,
          );
        }
      }
      if (s.failureReason) console.log(`${chalk.bold('Failure:')} ${s.failureReason}`);
      if (s.lastRecoveryTrigger && s.lastCorrectionMessage)
        console.log(`${chalk.bold('Recovery note:')} ${s.lastCorrectionMessage}`);
      if (s.taskExecution) {
        const task = s.taskExecution;
        console.log(`${chalk.bold('Logical task:')} ${task.taskId} (${task.podCount} pods)`);
        console.log(`${chalk.bold('Execution:')} ${task.executionId}`);
        console.log(
          `${chalk.bold('Task runs:')} ${task.agentRunCount} recorded agent runs, ${task.providerAttemptCount} provider attempts, ${task.validationExecutionCount} validations`,
        );
        console.log(
          task.delivery
            ? `${chalk.bold('PR receipts:')} ${task.delivery.receiptCount} confirmed, ${task.delivery.unresolvedCount} unresolved of ${task.delivery.intentCount} intents (durable ledger only; historical URLs excluded)`
            : `${chalk.bold('PR receipts:')} unavailable`,
        );
        const disposition = task.delivery?.disposition;
        console.log(
          disposition
            ? `Last recorded PR status: ${disposition.openCount} open · ${disposition.mergedCount} merged · ${disposition.closedCount} closed · ${disposition.unavailableCount} unavailable`
            : 'PR disposition observations unavailable.',
        );
        if (task.merge) {
          const merge = task.merge;
          console.log(
            `Source-bound merges: ${merge.mergedPrCount} merged PRs · ${merge.requestCount} recorded requests · ${merge.unresolvedPrCount} unresolved of ${merge.prCount} PRs`,
          );
          console.log(
            `${merge.mergedWithoutRecordedRequestCount} merged PRs observed with no recorded request; merge actor is not inferred.`,
          );
          console.log(`Last recorded closed PRs: ${merge.closedPrCount ?? 'unavailable'}`);
          console.log('Source-bound journal only; historical PR URLs excluded.');
        } else console.log('Source-bound merge evidence unavailable.');
        console.log('Current provider status unverified.');
        console.log(
          `${chalk.bold('Task tokens:')} ${describeTaskBudgetUsage(task, task.tokenBudget)}`,
        );
        console.log(
          `${chalk.bold('Stored task cost subtotal:')} $${task.recordedCostUsd.toFixed(4)} (${task.telemetry} telemetry)`,
        );
        console.log('Billing unverified; stored amounts can include estimates.');
        if (task.costEvidence) {
          const evidence = task.costEvidence;
          console.log(
            `Known estimates: $${evidence.knownEstimatedCostUsd.toFixed(4)}; ${evidence.unavailablePhaseCount} identified phases with unavailable cost; ${evidence.conflictingPodCount} pods with conflicting attribution`,
          );
          for (const item of evidence.diagnostics) console.log(`${item.podId}: ${item.message}`);
          if (evidence.omittedDiagnosticCount > 0)
            console.log(`${evidence.omittedDiagnosticCount} additional cost diagnostics omitted.`);
        } else console.log('Cost provenance unavailable.');

        for (const diagnostic of task.diagnostics) console.log(chalk.dim(diagnostic));
        console.log(task.budgetCheck?.reason ?? 'Task budget admission evidence unavailable.');
      } else console.log(chalk.yellow('Task accounting unavailable'));
      const preservationFailed = s.failureReason?.includes(WORKSPACE_PRESERVATION_FAILED) ?? false;
      const sourceSaved =
        s.finalization?.sourcePreservedAt ??
        (preservationFailed
          ? chalk.red('NOT saved — original container retained (see Failure for next steps)')
          : 'not verified');
      if (s.finalization?.agentSettledAt) {
        console.log(`${chalk.bold('Agent settled:')} ${s.finalization.agentSettledAt}`);
        console.log(`${chalk.bold('Finalization:')} ${s.finalization.phase}`);
        console.log(`${chalk.bold('Source saved:')} ${sourceSaved}`);
        if (s.finalization.pendingDecisionId)
          console.log(
            'Human decision remains unanswered; respond to the pending question before continuation.',
          );
      } else if (s.finalization?.sourcePreservedAt || preservationFailed) {
        // An abnormal worker exit can preserve (or fail to preserve) source
        // without a settled result; the operator still needs to see it (#670).
        console.log(`${chalk.bold('Source saved:')} ${sourceSaved}`);
      }
      for (const diagnostic of s.recordDiagnostics ?? [])
        console.log(chalk.yellow(`Record unavailable: ${diagnostic.field} (${diagnostic.code})`));
      console.log(formatReadinessLine(s));
      console.log(`${chalk.bold('Task:')}         ${s.task}`);
      console.log(`${chalk.bold('Model:')}        ${s.model}`);
      console.log(`${chalk.bold('Runtime:')}      ${s.runtime}`);
      console.log(`${chalk.bold('Branch:')}       ${s.branch}`);
      console.log(
        `${chalk.bold('Duration:')}     ${formatDurationFromDates(s.startedAt, s.completedAt)}`,
      );
      console.log(
        `${chalk.bold('Validation budget used:')} ${s.validationAttempts}/${s.maxValidationAttempts}`,
      );
      console.log(`${chalk.bold('Suite:')}        ${s.options?.validationSuite ?? 'full'}`);
      console.log(`${chalk.bold('Escalations:')}  ${s.escalationCount}`);
      console.log(
        `${chalk.bold('Changes:')}      ${s.filesChanged} files (+${s.linesAdded} -${s.linesRemoved})`,
      );
      if (s.mergeBlockReason) {
        console.log(`${chalk.bold('Merge:')}        ${chalk.yellow(`⏳ ${s.mergeBlockReason}`)}`);
      }
      if (s.previewUrl) {
        console.log(`${chalk.bold('Preview:')}      ${s.previewUrl}`);
      }
      if (s.plan) {
        console.log(chalk.bold('\nPlan:'));
        console.log(`  ${s.plan.summary}`);
        s.plan.steps.forEach((step, i) => {
          const isCurrent = s.progress && i + 1 === s.progress.currentPhase;
          const prefix = isCurrent ? chalk.cyan('→') : chalk.dim('·');
          console.log(`  ${prefix} ${i + 1}. ${step}`);
        });
      }
      if (s.progress) {
        console.log(
          `${chalk.bold('Progress:')}     ${s.progress.currentPhase}/${s.progress.totalPhases} — ${s.progress.phase}`,
        );
        console.log(`${chalk.bold('Phase:')}        ${chalk.dim(s.progress.description)}`);
      }
      if (s.pendingEscalation) {
        if (s.pendingEscalation.type === 'validation_override') {
          const p = s.pendingEscalation.payload as {
            findings: Array<{
              id: string;
              source: string;
              description: string;
              reasoning?: string;
            }>;
            attempt: number;
            maxAttempts: number;
          };
          console.log(
            chalk.yellow.bold(
              `\nRecurring validation findings need review (attempt ${p.attempt}/${p.maxAttempts}):`,
            ),
          );
          console.log(chalk.dim('  (Auto-hoisted to deeper review tier — still flagged)\n'));
          for (const [i, f] of p.findings.entries()) {
            const sourceLabel =
              f.source === 'fact_validation'
                ? 'Fact'
                : f.source === 'task_review'
                  ? 'Review'
                  : 'Req';
            console.log(`  ${chalk.bold(`[${i + 1}]`)} ${sourceLabel}: "${f.description}"`);
            if (f.reasoning) {
              console.log(`      ${chalk.dim(`→ ${f.reasoning}`)}`);
            }
          }
          console.log('');
          console.log(chalk.dim(`  ap tell ${s.id} dismiss       — dismiss all`));
          console.log(chalk.dim(`  ap tell ${s.id} dismiss 1     — dismiss finding #1`));
          console.log(chalk.dim(`  ap tell ${s.id} "fix: ..."    — provide guidance`));
        } else {
          const payload = s.pendingEscalation.payload;
          const infrastructure =
            s.pendingEscalation.type === 'report_blocker' &&
            (('kind' in payload && payload.kind === 'infrastructure') ||
              ('requiresResponse' in payload && payload.requiresResponse === false));
          console.log(
            chalk.yellow.bold(
              infrastructure
                ? '\nInfrastructure blocked (no answer requested):'
                : '\nPending escalation:',
            ),
          );
          console.log(`  Type: ${s.pendingEscalation.type}`);
          const p = s.pendingEscalation.payload;
          console.log(
            `  Message: ${'question' in p ? p.question : 'description' in p ? p.description : ''}`,
          );
          if ('recommendation' in p && p.recommendation)
            console.log(`  Recommendation: ${p.recommendation}`);
        }
      }
      if (s.lastValidationResult) {
        const vr = s.lastValidationResult;
        if (vr.executionDispatchId) console.log(`Validation dispatch: ${vr.executionDispatchId}`);
        const failure = vr.infrastructureFailure;
        if (failure) {
          const label = validationFactOperationLabel(failure) ?? failure.phase;
          const detail = validationExitUnverified(failure) ? ' · exit unverified' : '';
          console.log(`Last interruption: ${label}${detail} (${failure.code})`);
          if (validationExitUnverified(failure) && !vr.operationDiagnostic)
            console.log(
              `Inspect recovery with ap reconcile-validation ${s.id} --json before retrying.`,
            );
        }
        const color = vr.overall === 'pass' ? chalk.green : chalk.red;
        const diagnostic =
          vr.operationDiagnostic && describeValidationOperation(vr.operationDiagnostic);
        if (diagnostic) console.log(`Last attempt evidence: ${diagnostic}`);
        else if (vr.reviewSkipKind === 'review-failed' || vr.reviewSkipKind === 'review-timeout')
          console.log(
            chalk.red((vr.reviewSkipReason ?? 'Reviewer execution unavailable.').slice(0, 1024)),
          );
        for (const [phase, evidence] of [
          ['lint', vr.lint?.reusedEvidence],
          ['test', vr.test?.reusedEvidence],
        ] as const) {
          if (evidence)
            console.log(
              `${phase}: reused receipt ${evidence.receiptId}; originally executed ${evidence.originalExecutedAt} (${evidence.originalDurationMs} ms)`,
            );
        }
        console.log(
          `\n${chalk.bold('Last validation:')} ${color(vr.overall.toUpperCase())} (${vr.validationSuite ?? s.options?.validationSuite ?? 'full'}, attempt ${vr.attempt})`,
        );
      }
    });
  }
  program
    .command('status <id>')
    .description('Show detailed pod status')
    .option('--json', 'Output as JSON')
    .action(statusAction);

  // ap logs
  async function logsAction(
    id: string,
    opts: { build?: boolean; follow?: boolean; showReasoning?: boolean },
  ): Promise<void> {
    const client = getClient();
    const resolvedId = await resolvePodId(client, id);

    if (opts.follow) {
      const WebSocket = (await import('ws')).default;
      const token = await client.fetchToken();
      const wsUrl = client.getWebSocketUrl('/events');
      const ws = new WebSocket(wsUrl, {
        headers: { Authorization: `Bearer ${token}` },
      });

      await followLogs(ws, resolvedId, {
        onOpen: () => {
          console.log(chalk.dim(`Following pod ${resolvedId.slice(0, 8)}… (Ctrl+C to stop)\n`));
        },
        onEvent: (event) => {
          formatLogEvent(event as SystemEvent, { showReasoning: opts.showReasoning });
        },
      });

      return;
    }

    if (opts.build) {
      const logs = await withSpinner('Fetching logs...', () =>
        client.getSessionLogs(resolvedId, opts.build),
      );
      process.stdout.write(logs);
      return;
    }

    const logEvents = await withSpinner('Fetching logs...', async () => {
      const [events, denials] = await Promise.all([
        client.getSessionEvents(resolvedId),
        client.getFirewallDenials(resolvedId),
      ]);
      return [
        ...events.map(
          (event) =>
            ({
              type: 'pod.agent_activity',
              timestamp: event.timestamp,
              podId: resolvedId,
              event,
            }) satisfies AgentActivityEvent,
        ),
        ...denials.map(
          (denial) =>
            ({
              type: 'pod.firewall_denied',
              timestamp: denial.timestamp,
              podId: resolvedId,
              sni: denial.sni,
              src: denial.src,
            }) satisfies FirewallDeniedEvent,
        ),
      ].sort((a, b) => a.timestamp.localeCompare(b.timestamp));
    });
    for (const event of logEvents) {
      formatLogEvent(event, { showReasoning: opts.showReasoning });
    }
  }
  program
    .command('logs <id>')
    .description('Show pod logs')
    .option('--build', 'Show build logs instead of agent logs')
    .option('-f, --follow', 'Follow log output in real-time via WebSocket')
    .option('--show-reasoning', 'Include agent reasoning / thinking events (hidden by default)')
    .action(logsAction);

  // ap pause
  program
    .command('pause <id>')
    .description('Pause a running pod (container stays alive, agent suspended)')
    .action(async (id: string) => {
      const client = getClient();
      const resolvedId = await resolvePodId(client, id);
      await withSpinner('Pausing pod...', () => client.pauseSession(resolvedId));
      console.log(chalk.yellow(`Pod ${resolvedId} paused.`));
      console.log(chalk.dim('Resume with: ap tell <id> "<message>"'));
    });

  // ap nudge
  program
    .command('nudge <id> <message>')
    .description('Send a soft message to a running agent (picked up via check_messages)')
    .option(
      '--expected-target <sha256>',
      'Require the exact operator-target observation (no legacy fallback)',
    )
    .option('--actor <session-id>', 'Automation session label; requires --expected-target')
    .option('--json', 'Output guarded action receipt as JSON')
    .action(async (id: string, message: string, opts: GuardFlags) => {
      const client = getClient();
      if (opts.expectedTarget || opts.actor)
        return runGuardedOperatorAction(client, id, 'nudge', opts, message);
      const resolvedId = await resolvePodId(client, id);
      await withSpinner('Sending nudge...', () => client.nudgeSession(resolvedId, message));
      console.log(
        chalk.green('Nudge saved. It remains pending until the worker acknowledges receipt.'),
      );
    });

  // ap kick
  program
    .command('kick <id>')
    .description(
      'Unstick a pod: re-enqueues queued, or stops and fails stuck running/provisioning/validating',
    )
    .option('-r, --reason <reason>', 'Reason for the kick (audit trail)')
    .action(async (id: string, opts: { reason?: string }) => {
      const client = getClient();
      const resolvedId = await resolvePodId(client, id);
      const result = await withSpinner('Kicking pod...', () =>
        client.kickPod(resolvedId, opts.reason),
      );
      if (result.action === 'requeued') {
        console.log(chalk.green(`Pod ${resolvedId} re-enqueued.`));
      } else {
        console.log(chalk.yellow(`Pod ${resolvedId} force-failed — slot freed.`));
        console.log(
          chalk.dim(
            'Recover with: ap rework <id> (agent unfinished), ap resume <id> (retry checks/delivery) or ap force-complete <id>',
          ),
        );
      }
    });

  // ap continue-provider
  program
    .command('continue-provider <id>')
    .description('Continue a provider-limit pause, or recover a failed pod on its profile primary')
    .option(
      '--primary',
      "Explicitly recover a failed pod on the profile's current primary provider",
    )
    .action(async (id: string, opts: { primary?: boolean }) => {
      const client = getClient();
      const resolvedId = await resolvePodId(client, id);
      const result = await withSpinner('Continuing pod provider...', () =>
        client.continueProvider(resolvedId, { primary: opts.primary }),
      );
      if (result.action === 'primary-provider') {
        console.log(chalk.green(`Pod ${resolvedId} queued on its profile primary provider.`));
      } else {
        console.log(chalk.green(`Pod ${resolvedId} provider continuation queued.`));
      }
    });

  // ap accept-unmeasured-usage
  program
    .command('accept-unmeasured-usage <id>')
    .description(
      "Pod owner only: count the latest failed provider attempt's usage as unmeasured (audited) and continue the configured failover",
    )
    .requiredOption('--reason <text>', 'Why the attempt is accepted as unmeasured (10+ characters)')
    .option('--attempt <n>', 'Expected provider attempt number (must be the latest settled one)')
    .action(async (id: string, opts: { reason: string; attempt?: string }) => {
      const attempt = opts.attempt === undefined ? undefined : Number(opts.attempt);
      if (attempt !== undefined && (!Number.isSafeInteger(attempt) || attempt <= 0))
        throw new Error('--attempt must be a positive integer');
      const client = getClient();
      const resolvedId = await resolvePodId(client, id);
      const result = await withSpinner('Recording unmeasured usage acceptance...', () =>
        client.acceptUnmeasuredUsage(resolvedId, {
          reason: opts.reason,
          ...(attempt !== undefined && { attempt }),
        }),
      );
      console.log(
        chalk.green(
          `Pod ${resolvedId} provider attempt #${result.receipt.providerAttemptOrdinal} usage accepted as unmeasured (receipt ${result.receipt.id}).`,
        ),
      );
      if (result.continuation === 'queued')
        console.log(chalk.green('Configured provider failover queued.'));
      else if (result.continuation === 'unavailable')
        console.log(
          chalk.yellow(`Provider failover not queued: ${result.message ?? 'unavailable'}`),
        );
      else console.log(chalk.dim('No provider-limit pause to continue; use ap resume if needed.'));
    });

  program
    .command('files <id>')
    .description('Read preserved pod files without waking the worker')
    .option('--path <path>', 'Read one relative file path')
    .option(
      '--partial',
      'Read the captured, incomplete research-output.md of a failed research pod',
    )
    .option('--json', 'Output full content as JSON')
    .action(async (id: string, opts: { path?: string; partial?: boolean; json?: boolean }) => {
      if (opts.partial && opts.path)
        throw new Error('--partial selects research-output.md; omit --path');
      const client = getClient();
      if (opts.partial) {
        const report = await client.getPartialResearch(id);
        if (opts.json) console.log(JSON.stringify(report));
        else {
          const { podId, generation, cycle, capturedAt, sha256 } = report.provenance;
          console.error(
            `Incomplete / unreviewed — ${podId}, generation ${generation}, cycle ${cycle}, captured ${capturedAt} (SHA-256 ${sha256})`,
          );
          process.stdout.write(report.content);
        }
        return;
      }
      const result = opts.path
        ? await client.getPodFile(id, opts.path)
        : await client.listPodFiles(id);
      if (opts.json) console.log(JSON.stringify(result));
      else if ('content' in result) process.stdout.write(result.content);
      else for (const file of result.files) console.log(file.path);
    });

  // ap tell
  program
    .command('tell <id> <message>')
    .description('Send a message to a pod (for escalations or guidance)')
    .option(
      '--expected-target <sha256>',
      'Require the exact operator-target observation (no legacy fallback)',
    )
    .option('--actor <session-id>', 'Automation session label; requires --expected-target')
    .option('--json', 'Output guarded action receipt as JSON')
    .action(async (id: string, message: string, opts: GuardFlags) => {
      const client = getClient();
      if (opts.expectedTarget || opts.actor)
        return runGuardedOperatorAction(client, id, 'reply', opts, message);
      const resolvedId = await resolvePodId(client, id);
      const result = await withSpinner('Sending message...', () =>
        client.sendMessage(resolvedId, message),
      );
      console.log(
        result?.action === 'continue-budget'
          ? chalk.green(budgetContinuedMessage(resolvedId))
          : chalk.green('Message recorded.'),
      );
    });

  // ap approve
  program
    .command('approve [id]')
    .description(
      'Approve a validated pod for merge, or publish checked retained source for PR review only',
    )
    .option(
      '--publish-only',
      'Publish/update a checked retained-continuation PR without merging; requires --reason',
    )
    .option('--squash', 'Squash commits on merge')
    .option('--reason <reason>', 'Reason for approving readiness that needs review')
    .option('--all-validated', 'Approve all validated pods')
    .option(
      '--expected-target <sha256>',
      'Require the exact operator-target observation (no legacy fallback)',
    )
    .option('--actor <session-id>', 'Automation session label; requires --expected-target')
    .option('--json', 'Output guarded action receipt as JSON')
    .action(
      async (
        id: string | undefined,
        opts: GuardFlags & {
          squash?: boolean;
          reason?: string;
          allValidated?: boolean;
          publishOnly?: boolean;
        },
      ) => {
        if (opts.expectedTarget || opts.actor) {
          if (!id || opts.allValidated || opts.publishOnly || opts.reason || opts.squash)
            throw new Error(
              'Guarded approval requires one exact pod and no waiver, bulk, publication-only or squash flags',
            );
          return runGuardedOperatorAction(getClient(), id, 'approve', opts);
        }
        if (
          opts.publishOnly &&
          (opts.allValidated || opts.squash || !opts.reason || opts.reason.trim().length < 10)
        )
          throw new Error(
            '--publish-only requires one pod and --reason; omit --all-validated and --squash.',
          );
        const client = getClient();

        if (opts.allValidated) {
          const result = await withSpinner('Approving all validated pods...', () =>
            client.approveAllValidated(),
          );
          printApproveAllResult(result);
          return;
        }

        if (!id) {
          console.error(chalk.red('Provide a pod ID or use --all-validated'));
          process.exit(1);
        }

        const resolvedId = await resolvePodId(client, id);
        const approvalOptions = {
          ...(opts.squash !== undefined ? { squash: opts.squash } : {}),
          ...(opts.reason !== undefined ? { reason: opts.reason } : {}),
        };
        if (opts.publishOnly) {
          await withSpinner('Publishing PR only...', () =>
            client.publishSessionPr(resolvedId, opts.reason!),
          );
          console.log(
            chalk.green(`PR published for ${resolvedId}; merge remains a separate approval.`),
          );
        } else {
          await withSpinner('Approving pod...', () =>
            client.approveSession(resolvedId, approvalOptions),
          );
          console.log(chalk.green(`Pod ${resolvedId} approved.`));
        }
      },
    );

  // ap reject
  program
    .command('reject <id> <feedback>')
    .description('Reject a pod and send it back for rework')
    .action(async (id: string, feedback: string) => {
      const client = getClient();
      const resolvedId = await resolvePodId(client, id);
      await withSpinner('Rejecting pod...', () => client.rejectSession(resolvedId, feedback));
      console.log(chalk.yellow(`Pod ${resolvedId} rejected with feedback.`));
    });

  // ap kill
  type KillOptions = {
    allFailed?: boolean;
    requestKey?: string;
    previewToken?: string;
    acknowledgeDataLoss?: boolean;
  };
  type AbandonOptions = KillOptions & { apply?: boolean; expectedSelection?: string };
  async function disposalAction(
    client: AutopodClient,
    id: string,
    intent: 'kill' | 'delete',
    requestKey: string = randomUUID(),
    kill?: KillOptions,
  ): Promise<void> {
    const pod = await client.getSession(id);
    if (pod.id !== id) throw new Error('Use the exact full pod ID.');
    if (intent === 'kill' && pod.executionTarget === 'sandbox') {
      if (!kill?.previewToken && !kill?.acknowledgeDataLoss) {
        const preview = await client.previewAzureSandboxKill(id);
        if (
          preview?.intent !== 'azure-sandbox-kill' ||
          preview.podId !== id ||
          preview.generation !== pod.lifecycleGeneration ||
          !preview.scope ||
          !preview.previewToken ||
          !Array.isArray(preview.sandboxIds) ||
          !preview.sandboxIds.length
        )
          throw new Error('The daemon did not return an exact Azure Kill preview.');
        console.log(
          `Pod ${id} · generation ${preview.generation}\nAzure namespace ${preview.scope}\nSandboxes ${preview.sandboxIds.join(', ')}`,
        );
        console.log(
          'Kill permanently deletes sandbox-only files and reports. Pod history, host checkouts, stored artifacts, pushed branches and PRs are retained.',
        );
        console.log(
          `To confirm this selection within two minutes: ap kill ${id} --preview-token ${preview.previewToken} --acknowledge-data-loss`,
        );
        return;
      }
      if (!kill.previewToken || !kill.acknowledgeDataLoss)
        throw new Error(
          'Azure Kill requires both --preview-token and --acknowledge-data-loss. Run Kill without flags to preview.',
        );
      console.log(
        `Request ${requestKey} for exact pod ${id}. If the reply is lost, read ap disposal ${id}.`,
      );
      const receipt = await client.requestOperatorDisposal(id, {
        intent: 'azure-sandbox-kill',
        acknowledgeDataLoss: true,
        previewToken: kill.previewToken,
        expectedGeneration: pod.lifecycleGeneration,
        requestKey,
      });
      if (
        receipt?.contract !== 'azure-sandbox-kill-v1' ||
        receipt.intent !== 'azure-sandbox-kill' ||
        receipt.podId !== id ||
        receipt.generation !== pod.lifecycleGeneration ||
        receipt.requestKey !== requestKey ||
        receipt.scope !== 'azure-sandboxes-only'
      )
        throw new Error(
          `The daemon did not confirm the exact Azure Kill receipt. Read ap disposal ${id}.`,
        );
      console.log(
        `Azure Kill accepted for ${id} (${receipt.state}). Check ap disposal ${id} --observe.`,
      );
      return;
    }
    if (intent === 'kill' && pod.executionTarget !== 'local')
      throw new Error('The pod execution target is unknown. Refresh or upgrade the daemon.');
    if (kill?.previewToken || kill?.acknowledgeDataLoss)
      throw new Error('Azure Kill confirmation flags require an Azure sandbox pod.');
    console.log(
      `Request ${requestKey} for exact pod ${id}. If the reply is lost, read ap disposal ${id}; do not invent another request.`,
    );
    const receipt = await client.requestOperatorDisposal(id, {
      requestKey,
      expectedGeneration: pod.lifecycleGeneration,
      intent,
      ...(intent === 'delete' ? { acknowledgeDataLoss: true as const } : {}),
    });
    console.log(
      `${intent === 'kill' ? 'Kill' : 'Delete'} accepted for ${id}: ${receipt.state}. Acceptance does not confirm physical completion. Read ap disposal ${id}.`,
    );
  }
  program
    .command('delete <id>')
    .description('Request permanent discard for an exact pod; retains readable history')
    .requiredOption(
      '--acknowledge-data-loss',
      'Permanently discard unpublished files and execution resources',
    )
    .option('--request-key <key>', 'Idempotency key; retain it across lost replies')
    .action(async (id: string, opts: { requestKey?: string }) =>
      disposalAction(getClient(), id, 'delete', opts.requestKey),
    );
  program
    .command('abandon <ids...>')
    .description('Preview or abandon exact runs while preserving their history')
    .option('--apply', 'Apply the reported action to the selected IDs')
    .option('--expected-selection <sha256>', 'Exact batch selection digest printed by preview')
    .option('--preview-token <token>', 'Azure Kill preview token for a single exact ID')
    .option('--acknowledge-data-loss', 'Confirm permanent loss of sandbox-only files and reports')
    .option('--request-key <key>', 'Idempotency key for a single exact ID')
    .action(async (ids: string[], opts: AbandonOptions) => {
      if (
        ids.length > 16 ||
        new Set(ids).size !== ids.length ||
        ids.some((id) => !/^[a-zA-Z0-9_-]{1,128}$/.test(id))
      )
        throw new Error('Select up to 16 distinct exact pod IDs.');
      if (
        ((opts.previewToken || opts.acknowledgeDataLoss) &&
          (!opts.apply || ids.length !== 1 || !opts.previewToken || !opts.acknowledgeDataLoss)) ||
        (opts.requestKey && (!opts.apply || ids.length !== 1))
      )
        throw new Error(
          'Azure confirmation requires --apply, one ID, a preview token and loss acknowledgement. A request key also requires --apply and one ID.',
        );
      if (
        (opts.expectedSelection !== undefined && (!opts.apply || opts.previewToken)) ||
        (opts.apply && !opts.previewToken && !/^[a-f0-9]{64}$/.test(opts.expectedSelection ?? ''))
      )
        throw new Error(
          'Run Abandon preview first, then apply with its --expected-selection digest.',
        );
      const client = getClient();
      async function inspectTarget(id: string) {
        try {
          const pod = await client.getSession(id);
          if (pod.id !== id) throw new Error('Use the exact full pod ID.');
          const { receipt } = await client.getOperatorDisposal(id);
          if (receipt && (receipt.podId !== id || receipt.generation !== pod.lifecycleGeneration))
            throw new Error('Disposal receipt does not bind this exact generation.');
          if (pod.executionTarget !== 'local' && pod.executionTarget !== 'sandbox')
            throw new Error('Unsupported execution backend.');
          return { id, pod, receipt } as const;
        } catch (error) {
          return { id, reason: error instanceof Error ? error.message : String(error) } as const;
        }
      }
      const targets = [];
      for (const id of ids) targets.push(await inspectTarget(id));
      const selectionDigest = createHash('sha256')
        .update(
          JSON.stringify([
            'abandon-selection-v1',
            targets.map((target) =>
              target.pod
                ? [
                    target.id,
                    target.pod.lifecycleGeneration,
                    target.pod.executionTarget,
                    target.pod.containerId ?? null,
                    target.receipt?.requestKey ?? null,
                    target.receipt?.intent ?? null,
                  ]
                : [target.id, 'refused'],
            ),
          ]),
        )
        .digest('hex');
      if (opts.expectedSelection !== undefined && opts.expectedSelection !== selectionDigest)
        throw new Error(
          'Abandon targets changed; preview the exact batch again. No actions applied.',
        );
      const results = [];
      for (const target of targets) {
        const { id, pod } = target;
        if (!pod) {
          results.push({ id, outcome: 'refused', reason: target.reason });
          continue;
        }
        let { receipt } = target;
        try {
          if (opts.previewToken && (receipt || pod.executionTarget !== 'sandbox'))
            throw new Error('Azure confirmation requires an unfenced sandbox run.');
          const action = receipt
            ? 'observe'
            : pod.executionTarget === 'sandbox'
              ? 'azure-sandbox-kill'
              : 'kill';
          if (!receipt && action === 'azure-sandbox-kill' && !opts.previewToken) {
            const preview = await client.previewAzureSandboxKill(id);
            if (
              preview.intent !== action ||
              preview.podId !== id ||
              preview.generation !== pod.lifecycleGeneration ||
              !preview.scope ||
              !preview.sandboxIds?.length ||
              !preview.previewToken
            )
              throw new Error('The daemon did not return an exact Azure Kill preview.');
            results.push({
              id,
              action,
              preview,
              outcome: opts.apply ? 'refused' : 'preview',
              reason:
                'Permanent loss of sandbox-only files and reports requires a separate single-ID confirmation.',
            });
            continue;
          }
          if (opts.apply) {
            if (receipt) {
              if (
                !receipt.executionClosure &&
                !receipt.dockerExecutionClosure &&
                receipt.state === 'cleanup_pending'
              ) {
                let current: typeof receipt;
                try {
                  current = await client.observeOperatorExecutionClosure(id, receipt.requestKey);
                } catch (error) {
                  if (
                    error instanceof AutopodError &&
                    error.statusCode >= 400 &&
                    error.statusCode < 500
                  )
                    throw error;
                  results.push({
                    id,
                    action,
                    receipt,
                    outcome: 'pending',
                    reason: 'Observation was not confirmed. Inspect the exact disposal receipt.',
                  });
                  continue;
                }
                if (current.requestKey !== receipt.requestKey || current.intent !== receipt.intent)
                  throw new Error('The daemon did not return the exact observed receipt.');
                receipt = current;
              }
            } else {
              const requestKey = opts.requestKey ?? randomUUID();
              try {
                receipt = await client.requestOperatorDisposal(id, {
                  requestKey,
                  expectedGeneration: pod.lifecycleGeneration,
                  ...(action === 'azure-sandbox-kill'
                    ? {
                        intent: action,
                        previewToken: opts.previewToken!,
                        acknowledgeDataLoss: true,
                      }
                    : { intent: 'kill', expectedContainerId: pod.containerId ?? null }),
                });
              } catch (error) {
                if (
                  error instanceof AutopodError &&
                  error.statusCode >= 400 &&
                  error.statusCode < 500
                )
                  throw error;
                results.push({
                  id,
                  action,
                  requestKey,
                  outcome: 'pending',
                  reason:
                    'Submission was not confirmed. Inspect the exact disposal receipt before taking further action.',
                });
                continue;
              }
              if (receipt.requestKey !== requestKey || receipt.intent !== action)
                throw new Error('The daemon did not return the exact submitted receipt.');
            }
          }
          if (receipt && (receipt.podId !== id || receipt.generation !== pod.lifecycleGeneration))
            throw new Error('The daemon did not return a receipt for the exact generation.');
          const closed =
            pod.executionTarget === 'sandbox'
              ? receipt?.executionClosure?.proof === 'azure-sandboxes-absent' &&
                !!receipt.executionClosure.scope &&
                !!receipt.executionClosure.sandboxIds?.length
              : receipt?.state === 'stopped' ||
                receipt?.state === 'discarded' ||
                (receipt?.dockerExecutionClosure?.proof === 'docker-containers-stopped' &&
                  !!receipt.dockerExecutionClosure.engineId &&
                  !!receipt.dockerExecutionClosure.containerIds?.length);
          results.push({
            id,
            generation: pod.lifecycleGeneration,
            status: pod.status,
            executionTarget: pod.executionTarget,
            containerId: pod.containerId,
            action,
            receipt,
            outcome: closed ? 'verified' : opts.apply || receipt ? 'pending' : 'preview',
            ...(!closed &&
              receipt && {
                reason:
                  receipt.diagnostics?.at(-1) ?? 'Exact execution closure has not been recorded.',
              }),
          });
        } catch (error) {
          results.push({
            id,
            outcome: 'refused',
            reason: error instanceof Error ? error.message : String(error),
          });
        }
      }
      console.log(JSON.stringify({ selectionDigest, results }, null, 2));
      if (opts.apply && results.some((result) => result.outcome !== 'verified'))
        process.exitCode = 1;
    });
  program
    .command('disposal <id>')
    .description('Read exact pod History/Recovery cleanup receipt; never retries effects')
    .option('--observe', 'Verify execution closure, including externally deleted Azure sandboxes')
    .action(async (id: string, opts: { observe?: boolean }) => {
      const client = getClient();
      const { receipt } = await client.getOperatorDisposal(id);
      const result =
        receipt && opts.observe
          ? await client.observeOperatorDisposal(id, receipt.requestKey)
          : receipt;
      console.log(JSON.stringify(result, null, 2));
    });
  function registerKill(command: Command) {
    command
      .description('Stop an exact Docker pod or preview and confirm Azure sandbox deletion')
      .option('--all-failed', 'Kill all failed pods')
      .option('--request-key <key>', 'Idempotency key; retain it across lost replies')
      .option('--preview-token <token>', 'Confirm the exact Azure Kill preview')
      .option(
        '--acknowledge-data-loss',
        'Permanently lose files and reports stored only in Azure sandboxes',
      )
      .action(async (id: string | undefined, opts: KillOptions) => {
        if (opts.allFailed) {
          throw new Error(
            'Operator disposal requires an exact full pod ID. Scope-wide Kill is unavailable.',
          );
        }

        if (!id) {
          console.error(chalk.red('Provide an exact full pod ID'));
          process.exit(1);
        }

        await disposalAction(getClient(), id, 'kill', opts.requestKey, opts);
      });
  }
  registerKill(program.command('kill [id]'));

  // ap update-from-base
  program
    .command('update-from-base <id>')
    .description('Rebase pod branch onto latest base and restart validation')
    .action(async (id: string) => {
      const client = getClient();
      const resolvedId = await resolvePodId(client, id);
      const result = await client.updateFromBase(resolvedId);

      switch (result.action) {
        case 'queued_after_abort':
          console.log(
            'Validation is stopping. Update from base will run before the next validation step.',
          );
          break;
        case 'already_up_to_date':
          console.log(
            `Pod ${resolvedId} already contains latest ${result.baseBranch}. No validation started.`,
          );
          break;
        case 'rebased':
          console.log(`Rebased onto ${result.baseBranch}. Validation restarted.`);
          break;
        case 'conflict':
          console.log(`Rebase conflict while updating from ${result.baseBranch}:`);
          for (const file of result.conflicts) {
            console.log(`  ${file}`);
          }
          process.exit(1);
      }
    });

  // ap pod <sub> — aliases for ap logs / status / kill
  const podGroup = program.command('pod').description('Pod management shortcuts');
  podGroup
    .command('logs <id>')
    .description('Show pod logs')
    .option('--build', 'Show build logs instead of agent logs')
    .option('-f, --follow', 'Follow log output in real-time via WebSocket')
    .option('--show-reasoning', 'Include agent reasoning / thinking events (hidden by default)')
    .action(logsAction);
  podGroup
    .command('show <id>')
    .description('Show detailed pod status')
    .option('--json', 'Output as JSON')
    .action(statusAction);
  registerKill(podGroup.command('kill <id>'));

  registerLaunchCommand(podGroup, getClient, undefined, { name: 'create' });
}

function formatTimestamp(ts: string): string {
  try {
    const d = new Date(ts);
    return chalk.dim(d.toLocaleTimeString());
  } catch {
    return chalk.dim(ts);
  }
}

function formatLogEvent(
  event: SystemEvent & { type: string },
  opts: { showReasoning?: boolean } = {},
): void {
  const ts =
    'timestamp' in event ? formatTimestamp((event as { timestamp: string }).timestamp) : '';

  switch (event.type) {
    case 'pod.agent_activity': {
      const activity = event as AgentActivityEvent;
      const inner = activity.event;
      switch (inner.type) {
        case 'status':
          console.log(`${ts} ${chalk.dim(inner.message)}`);
          break;
        case 'tool_use': {
          if (inner.tool === 'tool_result') break; // skip noisy tool_result acks
          console.log(
            `${ts} ${chalk.cyan('[tool]')} ${formatToolUse(inner.tool, inner.input, 80)}`,
          );
          break;
        }
        case 'file_change': {
          const actionColor =
            inner.action === 'delete'
              ? chalk.red
              : inner.action === 'create'
                ? chalk.green
                : chalk.yellow;
          console.log(`${ts} ${actionColor(`[${inner.action}]`)} ${inner.path}`);
          break;
        }
        case 'complete':
          console.log(`${ts} ${chalk.bold('Worker reported a result:')} ${inner.result}`);
          break;
        case 'error':
          console.log(`${ts} ${chalk.red(inner.fatal ? '[FATAL] ' : '[error] ')}${inner.message}`);
          break;
        case 'escalation': {
          const p = inner.payload.payload;
          const desc =
            'question' in p
              ? p.question
              : 'description' in p
                ? (p as { description: string }).description
                : 'reason' in p
                  ? (p as { reason: string }).reason
                  : '(override)';
          console.log(
            `${ts} ${chalk.yellow.bold(`[escalation: ${inner.escalationType}]`)} ${desc}`,
          );
          break;
        }
        case 'plan':
          console.log(`${ts} ${chalk.magenta.bold('[plan]')} ${inner.summary}`);
          inner.steps.forEach((step: string, i: number) => {
            console.log(`${ts}   ${chalk.dim(`${i + 1}.`)} ${step}`);
          });
          break;
        case 'progress':
          console.log(
            `${ts} ${chalk.blue.bold(`[progress ${inner.currentPhase}/${inner.totalPhases}]`)} ${inner.phase} — ${inner.description}`,
          );
          break;
        case 'reasoning':
          if (!opts.showReasoning) break;
          console.log(
            `${ts} ${chalk.dim.italic(`[reasoning${inner.isRaw ? ' raw' : ''}]`)} ${chalk.dim(truncate(inner.text, 500))}`,
          );
          break;
        default:
          console.log(`${ts} ${chalk.dim(JSON.stringify(inner))}`);
      }
      break;
    }
    case 'pod.status_changed': {
      const sc = event as import('@autopod/shared').PodStatusChangedEvent;
      console.log(`${ts} ${chalk.blue(`Status: ${sc.previousStatus} → ${sc.newStatus}`)}`);
      break;
    }
    case 'pod.validation_started': {
      const vs = event as import('@autopod/shared').ValidationStartedEvent;
      console.log(`${ts} ${chalk.blue(`Validation started (attempt ${vs.attempt})`)}`);
      break;
    }
    case 'pod.validation_completed': {
      const vc = event as import('@autopod/shared').ValidationCompletedEvent;
      const color = vc.result.overall === 'pass' ? chalk.green : chalk.red;
      console.log(
        `${ts} ${color(`Validation ${vc.result.overall.toUpperCase()}`)} (${vc.result.validationSuite ?? 'full'}, attempt ${vc.result.attempt})`,
      );
      break;
    }
    case 'pod.firewall_denied': {
      const fw = event as FirewallDeniedEvent;
      console.log(`${ts} ${chalk.yellow('[firewall denied]')} ${fw.sni} from ${fw.src}`);
      break;
    }
    case 'pod.escalation_created': {
      const ec = event as import('@autopod/shared').EscalationCreatedEvent;
      const ep = ec.escalation.payload;
      const desc =
        'question' in ep
          ? ep.question
          : 'description' in ep
            ? (ep as { description: string }).description
            : 'reason' in ep
              ? (ep as { reason: string }).reason
              : '(override)';
      console.log(`${ts} ${chalk.yellow.bold(`[escalation: ${ec.escalation.type}]`)} ${desc}`);
      break;
    }
    case 'pod.escalation_resolved': {
      console.log(`${ts} ${chalk.green('Escalation resolved')}`);
      break;
    }
    case 'pod.completed': {
      const comp = event as import('@autopod/shared').PodCompletedEvent;
      const color = comp.finalStatus === 'complete' ? chalk.green.bold : chalk.red.bold;
      console.log(`${ts} ${color(`Pod ${comp.finalStatus}`)}`);
      break;
    }
    case 'pod.created': {
      const cr = event as import('@autopod/shared').PodCreatedEvent;
      const branchInfo =
        cr.pod.branch && cr.pod.baseBranch
          ? chalk.dim(` ${cr.pod.branch} -> ${cr.pod.baseBranch}`)
          : '';
      console.log(`${ts} ${chalk.blue('Pod created:')} ${cr.pod.id.slice(0, 8)}${branchInfo}`);
      break;
    }
    default:
      console.log(`${ts} ${chalk.dim(JSON.stringify(event))}`);
  }
}
