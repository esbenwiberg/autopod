import { beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createMockBridge as makeBridge } from './test-utils/mock-bridge.js';

type ToolHandler = (input: unknown) => Promise<{ content: Array<{ type: 'text'; text: string }> }>;
type ToolRegistration = {
  name: string;
  description: string;
  schema: z.ZodRawShape;
  handler: ToolHandler;
};

const { toolRegistrations } = vi.hoisted(() => ({
  toolRegistrations: [] as ToolRegistration[],
}));

vi.mock('@modelcontextprotocol/sdk/server/mcp.js', () => ({
  // biome-ignore lint/complexity/useArrowFunction: vitest 4 requires regular functions for class mocks
  McpServer: vi.fn().mockImplementation(function () {
    return {
      tool: vi.fn(
        (name: string, description: string, schema: z.ZodRawShape, handler: ToolHandler) => {
          toolRegistrations.push({ name, description, schema, handler });
        },
      ),
    };
  }),
}));

function getTool(name: string): ToolRegistration {
  const tool = toolRegistrations.find((registration) => registration.name === name);
  if (!tool) throw new Error(`Tool not registered: ${name}`);
  return tool;
}

describe('createEscalationMcpServer memory reporting schema', () => {
  it('offers deployment request and status without any pod approval or execution tool', async () => {
    const { createEscalationMcpServer } = await import('./server.js');
    const prepare = vi.fn(async () => ({ id: 'run', state: 'awaiting_approval' }));
    createEscalationMcpServer({
      podId: 'pod',
      bridge: makeBridge({
        getScopedTools: () => ({ deploymentPrepare: prepare, deploymentStatus: vi.fn() }),
      }),
    });
    const tool = getTool('deployment_request');
    const input = z
      .object(tool.schema)
      .parse({ request: { operationKey: 'once', scriptPath: 'deploy.sh' } });
    await tool.handler(input);
    expect(prepare).toHaveBeenCalledExactlyOnceWith({
      operationKey: 'once',
      scriptPath: 'deploy.sh',
      args: [],
    });
    expect(() =>
      z.object(tool.schema).parse({ request: { ...input.request, source: 'pod', approved: true } }),
    ).toThrow();
    expect(
      toolRegistrations
        .filter((tool) => tool.name.startsWith('deployment_'))
        .map((tool) => tool.name)
        .sort(),
    ).toEqual(['deployment_request', 'deployment_status']);
  });
  it('exposes only scoped brokers and rejects delivery mutations in the request schema', async () => {
    const { createEscalationMcpServer } = await import('./server.js');
    const read = vi.fn(async () => ({ data: 'logs' }));
    const mutate = vi.fn(async () => ({ state: 'uncertain' }));
    const activate = vi.fn(async () => ({ status: 'pending' }));
    createEscalationMcpServer({
      podId: 'pod',
      bridge: makeBridge({
        getScopedTools: () => ({ githubRead: read, githubMutate: mutate, pimActivate: activate }),
      }),
    });
    const input = z
      .object(getTool('github_read').schema)
      .parse({ request: { repositoryId: '1', resource: 'actions.jobLogs', jobId: 2 } });
    await getTool('github_read').handler(input);
    expect(read).toHaveBeenCalledWith({ repositoryId: '1', resource: 'actions.jobLogs', jobId: 2 });
    expect(() =>
      z.object(getTool('github_mutate').schema).parse({
        request: { repositoryId: '1', operation: 'prs.merge', operationKey: 'operation' },
      }),
    ).toThrow();
    expect(() =>
      z
        .object(getTool('pim_activate_selected').schema)
        .strict()
        .parse({ type: 'group', eligibilityId: 'id', requestId: 'request', principalId: 'other' }),
    ).toThrow();
    expect(mutate).not.toHaveBeenCalled();
    expect(activate).not.toHaveBeenCalled();
  });
  it('does not expose source credential injection to pod agents', async () => {
    const { createEscalationMcpServer } = await import('./server.js');
    createEscalationMcpServer({ podId: 'sess-1', bridge: makeBridge() });
    expect(toolRegistrations.map((tool) => tool.name)).not.toContain('request_credential');
  });
  beforeEach(() => {
    toolRegistrations.length = 0;
  });

  it('registers report_plan memory intent schema and passes accepted values to the bridge', async () => {
    const { createEscalationMcpServer } = await import('./server.js');
    const bridge = makeBridge();
    createEscalationMcpServer({ podId: 'sess-1', bridge });
    const reportPlan = getTool('report_plan');
    const schema = z.object(reportPlan.schema);
    const input = schema.parse({
      summary: 'Refactor auth module',
      steps: ['Extract interface'],
      memoryIntents: [{ memoryId: 'mem-1', reason: 'Use its repository convention.' }],
    });

    const result = await reportPlan.handler(input);

    expect(bridge.reportPlan).toHaveBeenCalledWith(
      'sess-1',
      'Refactor auth module',
      ['Extract interface'],
      [{ memoryId: 'mem-1', reason: 'Use its repository convention.' }],
    );
    expect(result.content[0]?.text).toContain('1 memory intent recorded');
  });

  it('documents the task brief limit without rejecting legacy plan payloads', async () => {
    const { createEscalationMcpServer } = await import('./server.js');
    const bridge = makeBridge();
    createEscalationMcpServer({ podId: 'sess-1', bridge });
    const reportPlan = getTool('report_plan');
    const schema = z.object(reportPlan.schema);
    expect(schema.shape.summary?.description).toContain('original task requested');
    expect(schema.shape.summary?.description).toContain('200 user-visible characters');
    const summary = 'a'.repeat(240);
    const input = schema.parse({ summary, steps: ['Inspect'] });
    await reportPlan.handler(input);
    expect(bridge.reportPlan).toHaveBeenCalledWith('sess-1', summary, ['Inspect'], undefined);
  });

  it('rejects invalid report_plan memory intent items before bridge invocation', async () => {
    const { createEscalationMcpServer } = await import('./server.js');
    const bridge = makeBridge();
    createEscalationMcpServer({ podId: 'sess-1', bridge });
    const schema = z.object(getTool('report_plan').schema);

    expect(() =>
      schema.parse({
        summary: 'Refactor auth module',
        steps: ['Extract interface'],
        memoryIntents: [{ memoryId: 'mem-1' }],
      }),
    ).toThrow();
  });

  it('registers report_task_summary memory outcome schema and passes accepted values to the bridge', async () => {
    const { createEscalationMcpServer } = await import('./server.js');
    const bridge = makeBridge();
    createEscalationMcpServer({ podId: 'sess-1', bridge });
    const reportTaskSummary = getTool('report_task_summary');
    const schema = z.object(reportTaskSummary.schema);
    const input = schema.parse({
      actualSummary: 'Done',
      deviations: [],
      memoryOutcomes: [
        { memoryId: 'mem-1', outcome: 'applied', reason: 'Used the repository convention.' },
        { memoryId: 'mem-2', outcome: 'not_applicable', reason: 'No matching files changed.' },
        { memoryId: 'mem-3', outcome: 'harmful_stale', reason: 'Contradicted current code.' },
      ],
    });

    const result = await reportTaskSummary.handler(input);

    expect(bridge.reportTaskSummary).toHaveBeenCalledWith(
      'sess-1',
      'Done',
      [],
      undefined,
      undefined,
      undefined,
      [
        { memoryId: 'mem-1', outcome: 'applied', reason: 'Used the repository convention.' },
        { memoryId: 'mem-2', outcome: 'not_applicable', reason: 'No matching files changed.' },
        { memoryId: 'mem-3', outcome: 'harmful_stale', reason: 'Contradicted current code.' },
      ],
      undefined,
      undefined,
    );
    expect(result.content[0]?.text).toContain('3 memory outcomes recorded');
  });

  it('registers report_task_summary review feedback response schema', async () => {
    const { createEscalationMcpServer } = await import('./server.js');
    const bridge = makeBridge();
    createEscalationMcpServer({ podId: 'sess-1', bridge });
    const reportTaskSummary = getTool('report_task_summary');
    const schema = z.object(reportTaskSummary.schema);
    const input = schema.parse({
      actualSummary: 'Fixed requested feedback',
      deviations: [],
      reviewFeedbackResponses: [
        {
          feedbackId: 'gh-comment-123',
          outcome: 'fixed',
          response: 'Renamed the option and added coverage.',
        },
        {
          feedbackId: 'ado-thread-456',
          outcome: 'needs_reviewer_decision',
          response: 'This request conflicts with the existing public API.',
        },
      ],
    });

    const result = await reportTaskSummary.handler(input);

    expect(bridge.reportTaskSummary).toHaveBeenCalledWith(
      'sess-1',
      'Fixed requested feedback',
      [],
      undefined,
      undefined,
      undefined,
      undefined,
      [
        {
          feedbackId: 'gh-comment-123',
          outcome: 'fixed',
          response: 'Renamed the option and added coverage.',
        },
        {
          feedbackId: 'ado-thread-456',
          outcome: 'needs_reviewer_decision',
          response: 'This request conflicts with the existing public API.',
        },
      ],
      undefined,
    );
    expect(result.content[0]?.text).toContain('2 review feedback responses recorded');
  });

  it('rejects invalid report_task_summary memory outcome values before bridge invocation', async () => {
    const { createEscalationMcpServer } = await import('./server.js');
    const bridge = makeBridge();
    createEscalationMcpServer({ podId: 'sess-1', bridge });
    const schema = z.object(getTool('report_task_summary').schema);

    expect(() =>
      schema.parse({
        actualSummary: 'Done',
        deviations: [],
        memoryOutcomes: [{ memoryId: 'mem-1', outcome: 'stale', reason: 'Invalid.' }],
      }),
    ).toThrow();
  });

  it('propagates daemon-side missing memory reporting rejections so the agent can retry', async () => {
    const { createEscalationMcpServer } = await import('./server.js');
    const bridge = makeBridge({
      reportTaskSummary: vi.fn(() => {
        throw new Error('memoryOutcomes is required because selected/injected memories exist.');
      }),
    });
    createEscalationMcpServer({ podId: 'sess-1', bridge });
    const reportTaskSummary = getTool('report_task_summary');
    const input = z.object(reportTaskSummary.schema).parse({
      actualSummary: 'Done',
      deviations: [],
    });

    await expect(reportTaskSummary.handler(input)).rejects.toThrow(/memoryOutcomes is required/);
  });

  it('describes optional fixed phases and review after affected-work self-checks', async () => {
    const { createEscalationMcpServer } = await import('./server.js');
    createEscalationMcpServer({ podId: 'pod', bridge: makeBridge() });
    const validation = getTool('validate_locally');
    expect(validation.description).toContain('Optional convenience');
    expect(validation.description).toContain('smallest meaningful checks');
    expect(validation.description).toContain('broaden for shared interfaces, migrations');
    expect(validation.description).toContain('does not select affected tests/files');
    expect(validation.description).toContain('setup -> lint -> build -> tests');
    expect(validation.description).toContain('rerun on each call when configured');
    expect(validation.description).toContain('tests are skipped automatically if build fails');
    expect(validation.description).toContain('structured results per phase');
    expect(validation.description).toContain('command exits only, not verified artifacts');
    expect(validation.description).toContain('configured enabled gates');
    expect(validation.description).not.toContain('Call before `report_task_summary`');
    const phases = validation.schema.phases?.description;
    expect(phases).toContain('not affected tests/files');
    expect(phases).toContain('Setup is prepended');
    expect(phases).toContain('Each selected phase still runs its full configured command');
    expect(phases).not.toContain('recommended for the final pre-completion check');
    const review = getTool('pre_submit_review').description;
    expect(review).toContain('after relevant self-checks and diff self-review');
    expect(review).toContain('a successful `validate_locally` call is not required');
    expect(review).toContain('At most two fresh critic executions');
    expect(review).not.toContain('AFTER `validate_locally` succeeds');
  });

  it('accepts setup in validate_locally phases schema and forwards it to validation', async () => {
    const { createEscalationMcpServer } = await import('./server.js');
    const bridge = makeBridge({
      runValidationPhase: vi.fn(async (_podId, phase) => ({
        phase,
        configured: true,
        passed: true,
        exitCode: 0,
        command: `${phase}-command`,
        durationMs: 1,
        output: '',
      })),
    });
    createEscalationMcpServer({ podId: 'sess-1', bridge });
    const validateLocally = getTool('validate_locally');
    const schema = z.object(validateLocally.schema);
    const input = schema.parse({ phases: ['setup', 'lint'] });

    const result = await validateLocally.handler(input);

    expect(bridge.runValidationPhase).toHaveBeenCalledWith('sess-1', 'setup');
    expect(bridge.runValidationPhase).toHaveBeenCalledWith('sess-1', 'lint');
    expect(result.content[0]?.text).toContain('"allCommandsExitedZero": true');
    expect(result.content[0]?.text).not.toContain('"passed"');
  });
});

describe('operator-message interlock', () => {
  beforeEach(() => {
    toolRegistrations.length = 0;
  });

  it('intercepts pending operator messages before expensive and terminal tools', async () => {
    const { createEscalationMcpServer } = await import('./server.js');
    for (const toolName of [
      'pre_submit_review',
      'validate_in_browser',
      'ask_ai',
      'report_task_summary',
    ]) {
      toolRegistrations.length = 0;
      const bridge = makeBridge({
        readOperatorGuidance: vi.fn().mockReturnValue({
          deliveryId: '00000000-0000-4000-8000-000000000001',
          messages: ['first', 'second'],
        }),
      });
      createEscalationMcpServer({ podId: 'sess-1', bridge });
      const inputs: Record<string, unknown> = {
        pre_submit_review: {},
        validate_in_browser: { url: 'http://localhost:3000', checks: ['works'] },
        ask_ai: { question: 'help' },
        report_task_summary: { actualSummary: 'done', deviations: [] },
      };
      const result = await getTool(toolName).handler(inputs[toolName]);
      expect(JSON.parse(result.content[0]?.text ?? '')).toMatchObject({
        interrupted: true,
        interruptedTool: toolName,
        operatorMessages: ['first', 'second'],
      });
      expect(bridge.runPreSubmitReview).not.toHaveBeenCalled();
      expect(bridge.validateBrowserUrl).not.toHaveBeenCalled();
      expect(bridge.callAdvisorModel).not.toHaveBeenCalled();
      expect(bridge.reportTaskSummary).not.toHaveBeenCalled();
    }
  });
});

describe('structured deferred check tool contract', () => {
  beforeEach(() => {
    toolRegistrations.length = 0;
  });

  const check = {
    id: 'mac-tests',
    check: 'xcodebuild test',
    reason: 'Linux worker',
    expectedExecutor: 'Mac',
  };

  it('forwards NOT-RUN context without creating a blocker', async () => {
    const { createEscalationMcpServer } = await import('./server.js');
    const bridge = makeBridge();
    createEscalationMcpServer({ podId: 'pod', bridge });
    const tool = getTool('report_task_summary');
    const input = z.object(tool.schema).parse({
      actualSummary: 'Implemented; Mac checks deferred',
      deviations: [],
      deferredChecks: [check],
    });
    const result = await tool.handler(input);
    expect(bridge.reportTaskSummary).toHaveBeenCalledWith(
      'pod',
      input.actualSummary,
      [],
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      [check],
    );
    expect(result.content[0]?.text).toContain('NOT-RUN');
    expect(bridge.createEscalation).not.toHaveBeenCalled();
    expect(bridge.incrementEscalationCount).not.toHaveBeenCalled();
  });

  it.each([
    'status',
    'required',
    'actor',
    'decision',
    'lifecycleGeneration',
    'repaired',
  ])('rejects worker authority field %s', async (field) => {
    const { createEscalationMcpServer } = await import('./server.js');
    const bridge = makeBridge();
    createEscalationMcpServer({ podId: 'pod', bridge });
    const schema = z.object(getTool('report_task_summary').schema);
    expect(() =>
      schema.parse({
        actualSummary: 'Done',
        deviations: [],
        deferredChecks: [{ ...check, [field]: 'approved' }],
      }),
    ).toThrow();
    expect(bridge.reportTaskSummary).not.toHaveBeenCalled();
  });

  it('bounds count and all strings without breaking legacy summaries', async () => {
    const { createEscalationMcpServer } = await import('./server.js');
    createEscalationMcpServer({ podId: 'pod', bridge: makeBridge() });
    const schema = z.object(getTool('report_task_summary').schema);
    const summary = { actualSummary: 'Done', deviations: [] };
    expect(schema.parse(summary)).not.toHaveProperty('deferredChecks');
    expect(() => schema.parse({ ...summary, deferredChecks: Array(51).fill(check) })).toThrow();
    for (const [field, max] of Object.entries({
      id: 128,
      check: 2000,
      reason: 2000,
      expectedExecutor: 256,
      requiredFactId: 128,
    })) {
      expect(() =>
        schema.parse({ ...summary, deferredChecks: [{ ...check, [field]: ' '.repeat(2) }] }),
      ).toThrow();
      expect(() =>
        schema.parse({ ...summary, deferredChecks: [{ ...check, [field]: 'x'.repeat(max + 1) }] }),
      ).toThrow();
    }
  });
});

describe('decision and infrastructure tool contracts', () => {
  beforeEach(() => {
    toolRegistrations.length = 0;
  });

  it('requires a recommendation and useful choices for new human decisions', async () => {
    const { createEscalationMcpServer } = await import('./server.js');
    createEscalationMcpServer({ podId: 'husky-booby', bridge: makeBridge() });
    const schema = z.object(getTool('ask_human').schema);
    expect(schema.safeParse({ question: 'Continue?' }).success).toBe(false);
    expect(
      schema.safeParse({
        question: 'Change scope?',
        recommendation: 'Keep scope because it meets the brief',
        options: ['Keep scope'],
      }).success,
    ).toBe(false);
    expect(
      schema.parse({
        question: 'Include archived records?',
        recommendation: 'Exclude them for screen parity',
        options: ['Exclude for screen parity', 'Include for complete audit'],
      }).kind,
    ).toBe('decision');
    expect(getTool('ask_human').description).toContain('report_blocker');
  });

  it('offers the original frozen manifest hash as declaration metadata, never a qualification tool', async () => {
    const { createEscalationMcpServer } = await import('./server.js');
    const declaration = {
      requirementsHash: 'a'.repeat(64),
      requirements: { version: 2 as const, executables: ['jq'] },
    };
    createEscalationMcpServer({
      podId: 'pod',
      bridge: makeBridge({ getExecutionPrerequisites: () => declaration }),
    });
    const schema = getTool('report_blocker').schema.prerequisiteBlocker;
    expect(schema?.description).toContain(declaration.requirementsHash);
    expect(schema?.description).toContain('Frozen declaration (NOT evidence)');
    expect(toolRegistrations.map((tool) => tool.name)).not.toContain('qualify_environment');
    expect(
      z.object(getTool('report_blocker').schema).safeParse({
        description: 'jq missing',
        attempted: [],
        needs: 'jq',
        phase: 'coding',
        prerequisiteBlocker: {
          version: 1,
          kind: 'missing-execution-prerequisites',
          requirementsHash: declaration.requirementsHash,
          launchers: ['jq'],
        },
      }).success,
    ).toBe(true);
  });

  it('defaults infrastructure ownership without accepting worker-selected response or lifecycle authority', async () => {
    const { createEscalationMcpServer } = await import('./server.js');
    createEscalationMcpServer({ podId: 'husky-booby', bridge: makeBridge() });
    const tool = getTool('report_blocker');
    expect(tool.description).toContain('expected external check');
    expect(tool.description).toContain('required runner failures remain blockers');
    const schema = z.object(tool.schema);
    const report = schema.parse({
      description: 'Runner unavailable',
      attempted: [],
      needs: 'Repair runner',
      requiresResponse: true,
      lifecycleGeneration: 99,
    });
    expect(report.owner).toBe('autopod');
    expect(report).not.toHaveProperty('requiresResponse');
    expect(report).not.toHaveProperty('lifecycleGeneration');
  });
});
