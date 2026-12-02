import { Command } from 'commander';
import { afterEach, expect, it, vi } from 'vitest';
import type { AutopodClient, ReviewerRun } from '../api/client.js';
import { registerReviewerRunsCommand } from './reviewer-runs.js';

afterEach(() => vi.restoreAllMocks());

const run: ReviewerRun = {
  id: 'review-00000000-0000-4000-8000-000000000001',
  podId: '12345678',
  executionTarget: 'sandbox',
  containerId: 'reviewer-sandbox',
  state: 'uncertain',
  cleanup: 'clean',
  runtime: 'codex',
  model: 'gpt-5',
  inputTokens: null,
  outputTokens: null,
  usageBasis: null,
  failureKind: 'exec-error',
  reconciledAt: null,
  reconciledBy: null,
  reconciliationNote: null,
  createdAt: 'now',
  updatedAt: 'now',
  requiresReconciliation: true,
};

function setup() {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const client = {
    listReviewerRuns: vi.fn(async () => [run]),
    reconcileReviewerRun: vi.fn(async () => ({
      ...run,
      usageBasis: 'unknown-accepted' as const,
      reconciledAt: 'later',
      requiresReconciliation: false,
    })),
  };
  const program = new Command().exitOverride();
  registerReviewerRunsCommand(program, () => client as unknown as AutopodClient);
  const parse = (...args: string[]) =>
    program.parseAsync(['reviewer-runs', '12345678', ...args], { from: 'user' });
  return { client, log, parse };
}

it('identifies a clean but unmetered failure and explains the exact accounting action', async () => {
  const { client, log, parse } = setup();
  await parse();
  expect(client.listReviewerRuns).toHaveBeenCalledExactlyOnceWith('12345678');
  expect(client.reconcileReviewerRun).not.toHaveBeenCalled();
  const output = log.mock.calls.flat().join('\n');
  expect(output).toContain('usage unknown');
  expect(output).toContain('cleanup clean');
  expect(output).toContain(`ap reviewer-runs 12345678 --reconcile ${run.id}`);
  expect(output).toContain('omitting counts accepts unknown usage');
});

it.each([
  { state: 'preparing', cleanup: 'pending', reason: 'still active' },
  { state: 'running', cleanup: 'uncertain', reason: 'still active' },
  { state: 'uncertain', cleanup: 'pending', reason: 'cleanup is still pending' },
] as const)('tells the operator to wait on $state/$cleanup instead of reconciling', async ({
  state,
  cleanup,
  reason,
}) => {
  const { client, log, parse } = setup();
  client.listReviewerRuns.mockResolvedValueOnce([{ ...run, state, cleanup }]);
  await parse();
  const output = log.mock.calls.flat().join('\n');
  expect(output).toContain(reason);
  expect(output).toContain('ap reviewer-runs 12345678');
  expect(output).not.toContain('--reconcile');
  expect(client.reconcileReviewerRun).not.toHaveBeenCalled();
});

it('shows allocation separately from unknown cleanup and does not offer unsupported reconciliation', async () => {
  const { client, log, parse } = setup();
  client.listReviewerRuns.mockResolvedValueOnce([
    {
      ...run,
      state: 'failed',
      cleanup: 'uncertain',
      containerId: null,
      allocationAttempted: true,
      operationDiagnostic: {
        version: 1,
        operation: 'reviewer_allocate',
        podId: run.podId,
        generation: 1,
        reviewerRunId: run.id,
        stage: 'sandbox allocation',
        allocation: 'attempted',
        modelDispatch: 'not_attempted_proven',
        cause: { statusCode: 403 },
      },
    },
  ]);
  await parse();
  const output = log.mock.calls.flat().join('\n');
  expect(output).toContain('Reviewer allocation failed (HTTP 403). Model not dispatched.');
  expect(output).toContain('resource cleanup unknown');
  expect(output).toContain(run.id);
  expect(output).not.toContain('--reconcile');
  expect(client.reconcileReviewerRun).not.toHaveBeenCalled();
});

it.each([
  'outstanding',
  null,
  undefined,
] as const)('does not offer reconciliation without local bridge settlement (%s)', async (bridgeCreateState) => {
  const { client, log, parse } = setup();
  client.listReviewerRuns.mockResolvedValueOnce([
    {
      ...run,
      executionTarget: 'local',
      state: 'failed',
      cleanup: 'uncertain',
      containerId: null,
      allocationAttempted: false,
      bridgeCreateState,
    },
  ]);
  await parse();
  const output = log.mock.calls.flat().join('\n');
  expect(output).toContain('Docker bridge creation is not confirmed settled');
  expect(output).not.toContain('--reconcile');
});

it('does not let a newer active row obscure an older actionable accounting hold', async () => {
  const { client, log, parse } = setup();
  const active: ReviewerRun = {
    ...run,
    id: 'review-00000000-0000-4000-8000-000000000002',
    state: 'running',
  };
  client.listReviewerRuns.mockResolvedValueOnce([active, run]);
  await parse();
  const output = log.mock.calls.flat().join('\n');
  expect(output).toContain(`${active.id}: reviewer is still active`);
  expect(output).not.toContain(`--reconcile ${active.id}`);
  expect(output).toContain(`--reconcile ${run.id}`);
  expect(client.reconcileReviewerRun).not.toHaveBeenCalled();
});

it('guides a measured run with uncertain cleanup without asking for usage', async () => {
  const { client, log, parse } = setup();
  client.listReviewerRuns.mockResolvedValueOnce([
    { ...run, state: 'completed', cleanup: 'uncertain', inputTokens: 7, outputTokens: 3 },
  ]);
  await parse();
  const output = log.mock.calls.flat().join('\n');
  expect(output).toContain('cleanup is unconfirmed');
  expect(output).toContain(`ap reviewer-runs 12345678 --reconcile ${run.id}`);
  expect(output).not.toContain('accepts unknown usage');
});

it('routes a reconciled failure to read-only checks-only eligibility inspection, not a retry', async () => {
  const { client, log, parse } = setup();
  await parse('--reconcile', run.id, '--note', 'Provider usage unavailable');
  expect(client.reconcileReviewerRun).toHaveBeenCalledExactlyOnceWith('12345678', run.id, {
    note: 'Provider usage unavailable',
  });
  const output = log.mock.calls.flat().join('\n');
  expect(output).toContain('uncertain');
  expect(output).toContain('usage unknown (accepted)');
  expect(output).toContain('not a review verdict or source proof');
  expect(output).toContain('ap retained-continuation 12345678 --json');
  expect(output).not.toMatch(/--apply|ap (resume|rework|approve|validate)/);
});

it('does not retry or report success if reconciliation fails', async () => {
  const { client, log, parse } = setup();
  client.reconcileReviewerRun.mockRejectedValueOnce(new Error('Reviewer run is still active'));
  await expect(
    parse('--reconcile', run.id, '--note', 'Provider usage unavailable'),
  ).rejects.toThrow('Reviewer run is still active');
  expect(client.reconcileReviewerRun).toHaveBeenCalledOnce();
  expect(client.listReviewerRuns).not.toHaveBeenCalled();
  expect(log).not.toHaveBeenCalled();
});

it('preserves the machine-readable listing and reconciliation receipt', async () => {
  const { client, log, parse } = setup();
  const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  await parse('--json');
  expect(write).toHaveBeenCalledExactlyOnceWith(`${JSON.stringify([run], null, 2)}\n`);
  write.mockClear();
  await parse('--reconcile', run.id, '--note', 'provider timed out', '--json');
  const receipt = await client.reconcileReviewerRun.mock.results[0]?.value;
  expect(write).toHaveBeenCalledExactlyOnceWith(`${JSON.stringify(receipt, null, 2)}\n`);
  expect(log).not.toHaveBeenCalled();
});

it('accepts unknown usage by default and passes reported usage only as a pair', async () => {
  const { client, parse } = setup();
  await parse('--reconcile', 'review-1', '--note', ' provider timed out ');
  await parse(
    '--reconcile',
    'review-1',
    '--note',
    'n',
    '--input-tokens',
    '5',
    '--output-tokens',
    '0',
  );
  expect(client.reconcileReviewerRun.mock.calls).toEqual([
    ['12345678', 'review-1', { note: 'provider timed out' }],
    ['12345678', 'review-1', { note: 'n', inputTokens: 5, outputTokens: 0 }],
  ]);
});

it.each([
  [['--reconcile', 'review-1'], '--note is required'],
  [['--reconcile', 'review-1', '--note', 'n', '--input-tokens', '5'], 'supplied together'],
  [
    ['--reconcile', 'review-1', '--note', 'n', '--input-tokens', '-1', '--output-tokens', '0'],
    'non-negative',
  ],
  [['--note', 'n'], 'require --reconcile'],
])('rejects malformed reconcile input %j', async (args, message) => {
  const { client, parse } = setup();
  await expect(parse(...args)).rejects.toThrow(message);
  expect(client.reconcileReviewerRun).not.toHaveBeenCalled();
});
