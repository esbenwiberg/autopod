import {
  type ActionDefinition,
  deploymentRequestSchema,
  externalCheckIdSchema,
  githubMutationSchema,
  githubReadSchema,
  inputPathSchema,
  prerequisiteBlockerV1Schema,
  referencePreviewPresetSchema,
  serviceReadSchema,
} from '@autopod/shared';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { PendingRequests } from './pending-requests.js';
import type { PodBridge } from './pod-bridge.js';
import { executeAction } from './tools/actions.js';
import { askAi } from './tools/ask-ai.js';
import { askHuman } from './tools/ask-human.js';
import { checkMessages } from './tools/check-messages.js';
import { memoryList } from './tools/memory-list.js';
import { memoryRead } from './tools/memory-read.js';
import { memorySearch } from './tools/memory-search.js';
import { memorySuggest } from './tools/memory-suggest.js';
import {
  consumeOperatorMessages,
  stringifyOperatorInterruption,
} from './tools/operator-message-interlock.js';
import { preSubmitReview } from './tools/pre-submit-review.js';
import { renderReference } from './tools/render-reference.js';
import { reportBlocker } from './tools/report-blocker.js';
import { reportPlan } from './tools/report-plan.js';
import { reportProgress } from './tools/report-progress.js';
import { deferredChecksSchema, reportTaskSummary } from './tools/report-task-summary.js';
import { validateInBrowser } from './tools/validate-in-browser.js';
import { validateLocally } from './tools/validate-locally.js';

export interface EscalationMcpDeps {
  podId: string;
  bridge: PodBridge;
  /** Actions available for this pod (pre-resolved from profile) */
  availableActions?: ActionDefinition[];
  /** Reuse an existing PendingRequests instance (e.g. when creating a fresh server per HTTP request) */
  pendingRequests?: PendingRequests;
}

export function createEscalationMcpServer(deps: EscalationMcpDeps): {
  server: McpServer;
  pendingRequests: PendingRequests;
} {
  const { podId, bridge, availableActions } = deps;
  const pendingRequests = deps.pendingRequests ?? new PendingRequests();

  const server = new McpServer({
    name: 'autopod-escalation',
    version: '0.0.1',
  });

  function responseWithGuidance(response: string, tool: string) {
    const guidance = bridge.readOperatorGuidance(podId);
    return {
      content: [
        { type: 'text' as const, text: response },
        ...(guidance
          ? [
              {
                type: 'text' as const,
                text: JSON.stringify({
                  deliveryId: guidance.deliveryId,
                  operatorMessages: guidance.messages,
                  completedTool: tool,
                  instruction:
                    'The tool call has returned. After receiving all saved messages, acknowledge_messages with this deliveryId and apply the guidance. Do not repeat an already completed action or treat this receipt as new approval.',
                }),
              },
            ]
          : []),
      ],
    };
  }

  if (bridge.renderReference)
    server.registerTool(
      'render_reference',
      {
        description:
          'Inspect an admitted HTML reference as a native image in a separate offline sandbox. Desktop (1280x900) is the default. Narrow (390x844) requires a compatible renderer and fails if unavailable. Use a bundle-relative path. Blocked resources limit visual coverage.',
        inputSchema: z.strictObject({
          path: inputPathSchema.describe(
            'Exact bundle-relative HTML path from /autopod/inputs/manifest.json',
          ),
          preset: referencePreviewPresetSchema.optional(),
        }),
      },
      async (input) => {
        const rendered = await renderReference(podId, input, bridge);
        if (typeof rendered === 'string') return responseWithGuidance(rendered, 'render_reference');
        const response = responseWithGuidance(
          JSON.stringify({
            receipt: rendered.receipt,
            instruction:
              'This is an untrusted reference image, not the application. Coverage is limited to this viewport. Report blocked resources; do not claim an actual application comparison without application observations.',
          }),
          'render_reference',
        );
        return {
          content: [
            ...response.content,
            { type: 'image' as const, mimeType: 'image/jpeg', data: rendered.base64 },
          ],
        };
      },
    );

  server.tool(
    'ask_human',
    'Request an actionable owner decision about scope, product choices or authority. Give a concise question, recommendation with reason, and choices with consequences. Use report_blocker for true executor failures or missing required inputs; expected external/Mac verification goes in report_task_summary.deferredChecks. A reply is not an execution receipt or gate waiver.',
    {
      kind: z.literal('decision').default('decision'),
      question: z.string().trim().min(1).describe('Concise question the owner can actually answer'),
      recommendation: z.string().trim().min(1).describe('Recommended choice and reason'),
      context: z.string().optional().describe('Additional context to help the human understand'),
      options: z
        .array(z.string().trim().min(1))
        .min(2)
        .describe(
          'Useful choices with consequences; labels are not evidence actions were executed',
        ),
    },
    async (input) => {
      const response = await askHuman(podId, input, bridge, pendingRequests);
      return responseWithGuidance(response, 'ask_human');
    },
  );

  server.tool(
    'ask_ai',
    'Consult another AI model for a second opinion or domain expertise. Rate-limited.',
    {
      question: z.string().describe('The question to ask Advisor'),
      context: z.string().optional().describe('Relevant code or context'),
      domain: z.string().optional().describe('Domain area (e.g., "security", "performance")'),
    },
    async (input) => {
      const interruption = consumeOperatorMessages(podId, 'ask_ai', bridge);
      if (interruption) {
        return {
          content: [{ type: 'text' as const, text: stringifyOperatorInterruption(interruption) }],
        };
      }
      const response = await askAi(podId, input, bridge);
      return { content: [{ type: 'text' as const, text: response }] };
    },
  );

  const executionPrerequisites = bridge.getExecutionPrerequisites?.(podId);
  const externalChecks = bridge.getDeclaredExternalChecks?.(podId);
  server.tool(
    'report_blocker',
    'Report a true executor/environment failure or missing required input; Autopod records a worker claim and holds completion. An owner scope hold or a check that ran and correctly failed is not an environment blocker. For an expected external check, supply explicit deferral context and record it in report_task_summary.deferredChecks. A deferral is not proof or a gate waiver; required runner failures remain blockers.',
    {
      description: z
        .string()
        .trim()
        .min(1)
        .describe('Plain-language description of the blocking issue'),
      attempted: z.array(z.string()).describe('List of approaches already attempted'),
      needs: z
        .string()
        .trim()
        .min(1)
        .describe('Required repair or missing input; say when no supported recovery exists'),
      owner: z.enum(['autopod', 'parent', 'validation']).default('autopod'),
      phase: z.string().optional().describe('Failing execution or validation phase'),
      externalCheckId: externalCheckIdSchema
        .optional()
        .describe(
          externalChecks
            ? `Record a frozen external check as NOT RUN without holding unrelated validation. Use its ID without deferral or prerequisiteBlocker: ${JSON.stringify(externalChecks.checks)}`
            : 'No frozen external checks are declared for this worker; omit this field.',
        ),
      deferral: z
        .object({
          check: z.string().trim().min(1).max(4000),
          expectedExecutor: z.string().trim().min(1).max(256),
          requiredFactId: z.string().trim().min(1).max(256).optional(),
        })
        .strict()
        .optional()
        .describe('Explicit expected external NOT RUN claim; never a proof or waiver'),
      prerequisiteBlocker: prerequisiteBlockerV1Schema
        .optional()
        .describe(
          `Optional prospective lookup-only launcher need referencing the original frozen v2 requirements hash and declared names. Not a repair claim, builder/private/native proof, receipt, permission or retry grant. Omit for legacy/unsupported needs; never infer a mapping from text. ${executionPrerequisites ? `Frozen declaration (NOT evidence): ${JSON.stringify(executionPrerequisites)}` : 'No frozen v2 declaration is available; omit this envelope.'}`,
        ),
    },
    async (input) => {
      const response = await reportBlocker(podId, input, bridge, pendingRequests, externalChecks);
      return responseWithGuidance(response, 'report_blocker');
    },
  );

  server.tool(
    'report_plan',
    'Report your implementation plan before writing any code. Fire-and-forget — does not block.',
    {
      summary: z
        .string()
        .describe(
          'Desktop Task brief: one plain-language sentence based only on what the original task requested (at most 200 user-visible characters). Do not summarize steps, progress, or results.',
        ),
      steps: z.array(z.string()).describe('Numbered steps you plan to take'),
      memoryIntents: z
        .array(
          z.object({
            memoryId: z.string().describe('ID of a selected/injected memory'),
            reason: z.string().describe('Short explanation of how you intend to use it'),
          }),
        )
        .optional()
        .describe(
          'Required when selected/injected memories exist: one item per memory describing intended use.',
        ),
    },
    async (input) => {
      const response = await reportPlan(podId, input, bridge);
      return { content: [{ type: 'text' as const, text: response }] };
    },
  );

  server.tool(
    'report_progress',
    'Report a phase transition in your work. Fire-and-forget — does not block.',
    {
      phase: z.string().describe('Name of the current phase (e.g., "Implementation", "Testing")'),
      description: z.string().describe('Brief description of what you are doing in this phase'),
      currentPhase: z.number().int().min(1).describe('Current phase number (1-based)'),
      totalPhases: z.number().int().min(1).describe('Total number of phases'),
    },
    async (input) => {
      const response = await reportProgress(podId, input, bridge);
      return { content: [{ type: 'text' as const, text: response }] };
    },
  );

  server.tool(
    'report_task_summary',
    'Report what you actually did and any deviations from your original plan. Call this as your final step before finishing. Fire-and-forget — does not block.',
    {
      actualSummary: z.string().describe('A concise description of what was actually accomplished'),
      how: z
        .string()
        .optional()
        .describe(
          'Implementation approach — key technical decisions, libraries chosen, patterns used. Helps reviewers understand why you built it this way.',
        ),
      deviations: z
        .array(
          z.object({
            step: z.string().describe('Which plan step this deviation relates to (e.g. "Step 2")'),
            planned: z.string().describe('What was originally planned for this step'),
            actual: z.string().describe('What was actually done instead'),
            reason: z.string().describe('Why the deviation was necessary'),
            kind: z
              .enum(['constraint', 'tradeoff', 'scope', 'bugfix', 'other'])
              .optional()
              .describe('Optional classification to help reviewer triage.'),
            impact: z
              .string()
              .optional()
              .describe('Optional impact summary to help the reviewer focus verification.'),
          }),
        )
        .describe(
          'Deviations from the original plan. Use an empty array if you followed the plan exactly.',
        ),
      deferredChecks: deferredChecksSchema
        .optional()
        .describe(
          'Expected external/Mac checks reported NOT-RUN, not pass/waive/repaired evidence. Use stable IDs; entries are preserved, conflicting reuse is rejected, and required checks still gate. Max 50 preserved entries; legacy fix-pod recycling may replace the entire summary.',
        ),
      factEvidence: z
        .array(
          z.object({
            factId: z.string().describe('The required fact id from contract.yaml'),
            artifactPath: z.string().describe('The artifact path that enforces the fact'),
            command: z.string().describe('The command used to verify the fact'),
            result: z
              .enum(['passed', 'failed', 'not-run'])
              .describe('Whether the fact command passed, failed, or was not run by the agent'),
            notes: z
              .string()
              .optional()
              .describe('Short note explaining the result or why it was not run'),
          }),
        )
        .optional()
        .describe(
          'Evidence for each required fact in contract.yaml. The daemon re-runs commands independently; this is the agent self-report.',
        ),
      factDeviations: z
        .array(
          z.object({
            factId: z
              .string()
              .describe('Required fact id that is impossible or invalid in current reality'),
            action: z
              .enum(['waive', 'replace'])
              .describe('Request to waive or replace the required fact'),
            reason: z.string().describe('Why this request is needed'),
            whyImpossible: z
              .string()
              .describe('Concrete explanation of why the current fact cannot be satisfied'),
            decision: z
              .enum(['approved_waive', 'approved_replace', 'rejected'])
              .optional()
              .describe('Optional human decision for this request. Omit while awaiting decision.'),
            replacement: z
              .object({
                artifactPath: z.string(),
                command: z.string(),
                proves: z.array(z.string()).optional(),
              })
              .optional(),
          }),
        )
        .optional()
        .describe(
          'Optional requests for human approval to waive/replace impossible required facts.',
        ),
      memoryOutcomes: z
        .array(
          z.object({
            memoryId: z.string().describe('ID of a selected/injected memory'),
            outcome: z
              .enum(['applied', 'not_applicable', 'harmful_stale'])
              .describe('Final outcome for this memory'),
            reason: z.string().describe('Short explanation for the outcome'),
          }),
        )
        .optional()
        .describe('Required when selected/injected memories exist: one final outcome per memory.'),
      reviewFeedbackResponses: z
        .array(
          z.object({
            feedbackId: z
              .string()
              .describe('Stable feedbackId shown in the PR fix task, e.g. gh-comment-123.'),
            outcome: z
              .enum(['fixed', 'not_applicable', 'needs_reviewer_decision', 'could_not_verify'])
              .describe('How the fix pod handled this review comment.'),
            response: z
              .string()
              .describe(
                'Concise reply for the daemon host to post to the PR thread/comment. Explain the code change, or why no code change was appropriate.',
              ),
          }),
        )
        .optional()
        .describe(
          'For PR fix pods: host-side replies to review feedback. Do not use PR APIs from the container.',
        ),
    },
    async (input) => {
      const interruption = consumeOperatorMessages(podId, 'report_task_summary', bridge);
      if (interruption) {
        return {
          content: [{ type: 'text' as const, text: stringifyOperatorInterruption(interruption) }],
        };
      }
      const response = await reportTaskSummary(podId, input, bridge);
      return { content: [{ type: 'text' as const, text: response }] };
    },
  );

  server.tool(
    'acknowledge_messages',
    'Acknowledge receipt of a complete operator guidance delivery returned by check_messages or an interrupted tool. Apply the guidance before continuing. This does not approve decisions or resume work. Repeat the same deliveryId if the acknowledgment response was lost.',
    { deliveryId: z.string().uuid() },
    async ({ deliveryId }) => {
      bridge.acknowledgeOperatorGuidance(podId, deliveryId);
      return {
        content: [
          { type: 'text' as const, text: JSON.stringify({ acknowledged: true, deliveryId }) },
        ],
      };
    },
  );

  server.tool(
    'check_messages',
    'Check if the human has sent you a message. Call between phases. Returns immediately.',
    {},
    async () => {
      const response = await checkMessages(podId, bridge);
      return { content: [{ type: 'text' as const, text: response }] };
    },
  );

  server.tool(
    'pre_submit_review',
    "Run a fast critic pass on your **cumulative diff** — every change you've made since the pod started, NOT just your latest commit. The reviewer sees the same bytes the daemon's full reviewer will see after `report_task_summary`, so a clean verdict here lets the daemon skip its Tier 1 review. Call after relevant self-checks and diff self-review, and before `report_task_summary`; a successful `validate_locally` call is not required. Report known failures and deferred checks honestly. At most two fresh critic executions are allowed per provider attempt; unchanged-diff cache hits and no-diff skips do not spend the budget. Findings are scoped to medium-and-above issues (logic bugs, security, broken contracts, undisclosed scope creep) — style/format is out of scope. The response echoes `filesReviewed` / `linesAdded` / `linesRemoved` so you can verify what was reviewed.",
    {
      plannedSummary: z
        .string()
        .optional()
        .describe(
          'Preview of the `actualSummary` you intend to pass to `report_task_summary`. Helps the reviewer assess whether the diff matches the claimed scope.',
        ),
      plannedDeviations: z
        .array(
          z.object({
            step: z.string(),
            planned: z.string(),
            actual: z.string(),
            reason: z.string(),
          }),
        )
        .optional()
        .describe('Preview of the `deviations` array you intend to disclose. Optional.'),
    },
    async (input) => {
      const interruption = consumeOperatorMessages(podId, 'pre_submit_review', bridge);
      if (interruption) {
        return {
          content: [{ type: 'text' as const, text: stringifyOperatorInterruption(interruption) }],
        };
      }
      const response = await preSubmitReview(podId, input, bridge);
      return { content: [{ type: 'text' as const, text: response }] };
    },
  );

  server.tool(
    'validate_locally',
    'Optional convenience for running fixed profile-configured setup, lint, build, and test commands inside your container. Choose the smallest meaningful checks for affected behavior, dependencies and contracts; broaden for shared interfaces, migrations, dependency/build configuration changes or uncertain impact. This tool does not select affected tests/files or accept command overrides. Returns structured results per phase; allCommandsExitedZero describes command exits only, not verified artifacts, test execution, or final validation. Inspect outputs and required evidence before claiming success. With no `phases` argument, runs setup -> lint -> build -> tests in order; setup is prepended to downstream requests and rerun on each call when configured, and tests are skipped automatically if build fails. Each selected phase runs its configured command. The daemon independently runs its configured enabled gates after you finish. Output is truncated to keep your context manageable.',
    {
      phases: z
        .array(z.enum(['setup', 'lint', 'build', 'tests']))
        .optional()
        .describe(
          'Optional subset of fixed command phases, not affected tests/files. Omit to run setup -> lint -> build -> tests. Setup is prepended to downstream requests and rerun on each call when configured. Each selected phase still runs its full configured command; phase selection does not scope that command to changed files.',
        ),
    },
    async (input) => {
      const response = await validateLocally(podId, input, bridge);
      return { content: [{ type: 'text' as const, text: response }] };
    },
  );

  server.tool(
    'validate_in_browser',
    'Open a browser in your container to verify web-visible behavior. URL must be localhost. Use this before committing when contract scenarios or required facts involve UI behavior.',
    {
      url: z
        .string()
        .describe(
          'The localhost URL to validate (e.g., http://localhost:3000/settings). Must be localhost or 127.0.0.1.',
        ),
      checks: z
        .array(z.string())
        .min(1)
        .describe(
          'Natural language checks to perform (e.g., "Verify there is a dark mode toggle that is visible and clickable")',
        ),
    },
    async (input) => {
      const interruption = consumeOperatorMessages(podId, 'validate_in_browser', bridge);
      if (interruption) {
        return {
          content: [{ type: 'text' as const, text: stringifyOperatorInterruption(interruption) }],
        };
      }
      const response = await validateInBrowser(podId, input, bridge);
      return { content: [{ type: 'text' as const, text: response }] };
    },
  );

  // ─── Memory tools ────────────────────────────────────────────────────────────
  server.tool(
    'memory_list',
    'List approved memories for a scope. Use this to check existing knowledge before starting work.',
    {
      scope: z
        .enum(['global', 'repository', 'profile', 'pod'])
        .describe(
          'global = cross-project, repository = this repository, profile = legacy profile only, pod = this pod only',
        ),
    },
    async (input) => {
      const response = await memoryList(podId, input, bridge);
      return { content: [{ type: 'text' as const, text: response }] };
    },
  );

  server.tool(
    'memory_read',
    'Read the full content of a memory entry by ID.',
    {
      id: z.string().describe('Memory entry ID from memory_list or memory_search'),
    },
    async (input) => {
      const response = await memoryRead(podId, input, bridge);
      return { content: [{ type: 'text' as const, text: response }] };
    },
  );

  server.tool(
    'memory_search',
    'Search memories by keyword within a scope.',
    {
      query: z.string().describe('Search text to match against path or content'),
      scope: z.enum(['global', 'repository', 'profile', 'pod']).describe('Scope to search within'),
    },
    async (input) => {
      const response = await memorySearch(podId, input, bridge);
      return { content: [{ type: 'text' as const, text: response }] };
    },
  );

  server.tool(
    'memory_suggest',
    'Suggest a memory for human approval. **Default is to skip.** Only suggest if you can name a specific future pod, on this repository, doing a different task, that would waste >5 minutes without this exact note. If you cannot picture the stuck moment concretely, do not call this tool. Filler is worse than nothing — an approval queue full of trivia gets ignored. Rationale is required and must name the future-pod scenario.',
    {
      scope: z
        .enum(['global', 'repository', 'profile', 'pod'])
        .describe(
          'global = applies everywhere, repository = this repository, profile = legacy profile only, pod = this pod only',
        ),
      path: z
        .string()
        .describe(
          'Path-like key for the memory, e.g. "/conventions/commits.md" or "/gotchas/azure-smb.md"',
        ),
      content: z.string().describe('The memory content (markdown supported, ≤400 chars preferred)'),
      rationale: z
        .string()
        .describe(
          'Required. One sentence naming the specific future-pod scenario this saves: "a pod doing X on this profile would waste Y minutes hitting Z". If you can\'t fill that in concretely, do not suggest the memory.',
        ),
    },
    async (input) => {
      const response = await memorySuggest(podId, input, bridge);
      return { content: [{ type: 'text' as const, text: response }] };
    },
  );

  // ─── Revalidation tool (only for workspace pods linked to a failed worker) ───
  const linkedId = bridge.getLinkedPodId(podId);
  if (linkedId) {
    server.tool(
      'trigger_revalidation',
      'Trigger revalidation on the linked failed worker pod. Call after you have committed and pushed your fixes. Pulls latest changes and runs validation (build, tests, smoke, AI review). Returns the result.',
      {},
      async () => {
        const result = await bridge.revalidateLinkedPod(linkedId);
        let text: string;
        if (!result.newCommits) {
          text =
            'No new commits found on the branch. Make sure you have committed and pushed your changes before triggering revalidation.';
        } else if (result.result === 'pass') {
          text = 'Revalidation PASSED! The linked worker pod has been transitioned to validated.';
        } else {
          text =
            'Revalidation FAILED. The fixes did not resolve all issues. Check the validation results and try again.';
        }
        return { content: [{ type: 'text' as const, text }] };
      },
    );
  }

  const scoped = bridge.getScopedTools?.(podId);
  if (scoped?.managedChildRequest && scoped.managedFamily) {
    const request = scoped.managedChildRequest;
    const family = scoped.managedFamily;
    server.registerTool(
      'managed_child_request',
      {
        description:
          'Commission one bounded worker from an operator-selected recipe. Reuse requestKey after a lost reply. A reservation is not proof of worker completion.',
        inputSchema: z
          .object({
            requestKey: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),
            recipe: z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/),
            brief: z.string().trim().min(1).max(2048),
            from: z
              .array(z.number().int().positive().safe())
              .min(1)
              .max(4)
              .refine((cursors) => new Set(cursors).size === cursors.length, {
                message: 'Result cursors must be distinct',
              })
              .optional(),
          })
          .strict(),
      },
      async (input) => ({
        content: [{ type: 'text' as const, text: JSON.stringify(await request(input)) }],
      }),
    );
    server.tool(
      'managed_family',
      'Read this parent’s retained managed worker history.',
      {},
      async () => ({ content: [{ type: 'text' as const, text: JSON.stringify(await family()) }] }),
    );
    if (scoped.managedResults) {
      const results = scoped.managedResults;
      server.registerTool(
        'managed_results',
        {
          description: 'Read retained managed worker results after an optional event cursor.',
          inputSchema: z
            .object({
              after: z.number().int().nonnegative().safe().optional(),
            })
            .strict(),
        },
        async (input) => ({
          content: [{ type: 'text' as const, text: JSON.stringify(await results(input)) }],
        }),
      );
    }
    if (scoped.managedWait) {
      const wait = scoped.managedWait;
      server.registerTool(
        'managed_wait',
        {
          description: 'Wait once for managed worker results after an optional event cursor.',
          inputSchema: z
            .object({
              after: z.number().int().nonnegative().safe().optional(),
              timeoutMs: z.number().int().positive().max(15_000).optional(),
            })
            .strict(),
        },
        async (input) => ({
          content: [{ type: 'text' as const, text: JSON.stringify(await wait(input)) }],
        }),
      );
    }
  }
  if (scoped?.deploymentPrepare && scoped.deploymentStatus) {
    const prepare = scoped.deploymentPrepare;
    const status = scoped.deploymentStatus;
    server.tool(
      'deployment_request',
      'Request deployment of the latest published default branch. This pins its exact commit and waits for operator approval. Reuse operationKey on retries. Pod changes are not deployed; the pod cannot approve or execute deployment.',
      { request: deploymentRequestSchema },
      async ({ request }) => ({
        content: [{ type: 'text' as const, text: JSON.stringify(await prepare(request)) }],
      }),
    );
    server.tool(
      'deployment_status',
      'Read the durable deployment decision and exit receipt. An uncertain outcome must be reconciled by the operator; do not submit another request.',
      { runId: z.string().uuid() },
      async ({ runId }) => ({
        content: [{ type: 'text' as const, text: JSON.stringify(await status(runId)) }],
      }),
    );
  }
  if (scoped?.serviceRules && scoped.serviceRead) {
    const list = scoped.serviceRules;
    const read = scoped.serviceRead;
    server.tool(
      'service_access_list',
      'List selected ADO read and Azure log rules. Listing does not activate PIM.',
      {},
      async () => ({ content: [{ type: 'text' as const, text: JSON.stringify(await list()) }] }),
    );
    server.tool(
      'service_read',
      'Read ADO code, PRs or work items, or selected Azure log tables through the daemon. Choose one rule from service_access_list. Log contains is literal text; arbitrary queries, writes and publication are unavailable.',
      { request: serviceReadSchema },
      async ({ request }) => ({
        content: [{ type: 'text' as const, text: JSON.stringify(await read(request)) }],
      }),
    );
  }
  if (scoped?.githubRead) {
    const read = scoped.githubRead;
    server.tool(
      'github_read',
      'Read permitted repository code, issues, PRs, workflow runs, jobs, logs and artifacts through AutoPod.',
      { request: githubReadSchema },
      async ({ request }) => ({
        content: [{ type: 'text' as const, text: JSON.stringify(await read(request)) }],
      }),
    );
  }
  if (scoped?.githubMutate) {
    const mutate = scoped.githubMutate;
    server.tool(
      'github_mutate',
      'Request a permitted issue change, issue/PR comment or workflow operation. Reuse operationKey to inspect a prior request; never resend an uncertain write with a new key. Push, PR creation/editing and merge belong to daemon delivery.',
      { request: githubMutationSchema },
      async ({ request }) => ({
        content: [{ type: 'text' as const, text: JSON.stringify(await mutate(request)) }],
      }),
    );
  }
  if (scoped?.pimSelections) {
    const list = scoped.pimSelections;
    server.tool(
      'pim_list_selected',
      'List this pod’s selected PIM assignments. This does not activate access.',
      {},
      async () => ({ content: [{ type: 'text' as const, text: JSON.stringify(await list()) }] }),
    );
  }
  if (scoped?.pimActivate) {
    const activate = scoped.pimActivate;
    server.tool(
      'pim_activate_selected',
      'Request activation of an assignment already selected for this pod. Pending approval is not active access. Use the same requestId to check an existing request.',
      {
        type: z.enum(['group', 'azure-role', 'directory-role']),
        eligibilityId: z.string().min(1),
        requestId: z.string().min(1).max(128),
      },
      async ({ type, eligibilityId, requestId }) => ({
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify(await activate(type, eligibilityId, requestId)),
          },
        ],
      }),
    );
  }

  // ─── Dynamic action tools ────────────────────────────────────
  // Register one MCP tool per available action from the profile's action policy
  if (availableActions) {
    for (const action of availableActions) {
      const zodShape = buildZodShape(action);
      server.tool(action.name, action.description, zodShape, async (input) => {
        const response = await executeAction(
          podId,
          action.name,
          input as Record<string, unknown>,
          bridge,
          pendingRequests,
        );
        return { content: [{ type: 'text' as const, text: response }] };
      });
    }
  }

  return { server, pendingRequests };
}

/**
 * Build a Zod shape from an ActionDefinition's params.
 * Maps our ParamDef types to Zod validators.
 */
function buildZodShape(action: ActionDefinition): Record<string, z.ZodTypeAny> {
  const shape: Record<string, z.ZodTypeAny> = {};

  for (const [name, def] of Object.entries(action.params)) {
    let schema: z.ZodTypeAny;

    switch (def.type) {
      case 'number':
        schema = z.number().describe(def.description);
        break;
      case 'boolean':
        schema = z.boolean().describe(def.description);
        break;
      default:
        if (def.enum) {
          schema = z.enum(def.enum as [string, ...string[]]).describe(def.description);
        } else {
          schema = z.string().describe(def.description);
        }
        break;
    }

    if (!def.required) {
      schema = schema.optional();
    }

    shape[name] = schema;
  }

  return shape;
}
