import { type MemoryEntry, type Pod, type Profile, parseSpecContract } from '@autopod/shared';
import { describe, expect, it } from 'vitest';
import { generateSystemInstructions } from './system-instructions-generator.js';

function makeProfile(overrides?: Partial<Profile>): Profile {
  return {
    name: 'test-profile',
    repoUrl: 'https://github.com/org/repo',
    defaultBranch: 'main',
    template: 'node22',
    buildCommand: 'npm run build',
    startCommand: 'npm start',
    healthPath: '/health',
    healthTimeout: 120,
    smokePages: [],
    maxValidationAttempts: 3,
    defaultModel: 'opus',
    defaultRuntime: 'claude',
    executionTarget: 'local',
    customInstructions: null,
    agentDonePrompt: null,
    escalation: {
      askHuman: true,
      askAi: { enabled: true, model: 'sonnet', maxCalls: 5 },
      advisor: { enabled: false },
      autoPauseAfter: 3,
      humanResponseTimeout: 3600,
    },
    extends: null,
    warmImageTag: null,
    warmImageBuiltAt: null,
    mcpServers: [],
    claudeMdSections: [],
    skills: [],
    networkPolicy: null,
    actionPolicy: null,
    outputMode: 'pr' as const,
    modelProvider: 'anthropic' as const,
    providerCredentials: null,
    testCommand: null,
    prProvider: 'github' as const,
    privateRegistries: [],
    registryPat: null,
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
    ...overrides,
  };
}

function makeSession(overrides?: Partial<Pod>): Pod {
  return {
    id: 'abc12345',
    profileName: 'test-profile',
    task: 'Add dark mode',
    status: 'running',
    model: 'opus',
    runtime: 'claude',
    executionTarget: 'local',
    branch: 'autopod/abc12345',
    containerId: null,
    worktreePath: null,
    validationAttempts: 0,
    maxValidationAttempts: 3,
    lastValidationResult: null,
    pendingEscalation: null,
    escalationCount: 0,
    skipValidation: false,
    createdAt: '2026-01-01T00:00:00Z',
    startedAt: null,
    completedAt: null,
    updatedAt: '2026-01-01T00:00:00Z',
    userId: 'user1',
    filesChanged: 0,
    linesAdded: 0,
    linesRemoved: 0,
    previewUrl: null,
    prUrl: null,
    plan: null,
    progress: null,
    claudeSessionId: null,
    pimGroups: null,
    ...overrides,
  };
}

describe('generateSystemInstructions', () => {
  it('uses the initial plan to write a bounded brief of the original request before coding', () => {
    const md = generateSystemInstructions(
      makeProfile(),
      makeSession(),
      'http://localhost:8080/mcp/x',
    );
    const plan = md.split('\n').find((line) => line.startsWith('1. **Plan first**'));
    expect(plan).toContain('Before writing any code');
    expect(plan).toContain('Then call `report_plan` with numbered steps');
    expect(plan).toContain('one plain-language sentence based only on the original task');
    expect(plan).toContain('what was requested, not your planned steps, progress, or results');
    expect(plan).toContain('200 user-visible characters or fewer');
  });
  it.each([
    ['claude', 'Prefer built-in `Edit`'],
    ['codex', 'native `apply_patch`'],
    ['pi', 'native `edit`'],
    ['copilot', 'native file-editing tools exposed by your runtime'],
  ] as const)('gives %s editing guidance with and without code-intel MCPs', (runtime, preferred) => {
    for (const withMcp of [false, true]) {
      const md = generateSystemInstructions(
        makeProfile(),
        makeSession({ runtime }),
        'http://localhost:8080/mcp/x',
        {
          injectedMcpServers: withMcp ? [{ type: 'stdio', name: 'serena', command: 'serena' }] : [],
        },
      );
      expect(md).toContain('## File Editing');
      expect(md).toContain(preferred);
      expect(md).toContain('Use only tools actually exposed in your session');
      expect(md).toContain('Shell/script edits remain appropriate');
      if (runtime !== 'claude') expect(md).not.toContain('`MultiEdit`');
      if (runtime !== 'codex') expect(md).not.toContain('`apply_patch`');
    }
  });

  it.each([
    'claude',
    'codex',
    'pi',
    'copilot',
  ] as const)('gives background-command guidance only to Claude workers (%s)', (runtime) => {
    const md = generateSystemInstructions(
      makeProfile(),
      makeSession({ runtime }),
      'http://localhost:8080/mcp/x',
    );
    const guidance =
      'Prefer foreground commands. If you background a long command, do not end your turn until it has finished and you have reported. Poll or wait for it instead.';
    if (runtime === 'claude') {
      expect(md).toContain('## Background Commands');
      expect(md).toContain(guidance);
    } else expect(md).not.toContain('## Background Commands');
  });

  it('does not add coding-edit guidance to research/artifact workflows', () => {
    const md = generateSystemInstructions(
      makeProfile({ outputMode: 'artifact' }),
      makeSession({ outputMode: 'artifact' }),
      'http://localhost:8080/mcp/x',
    );
    expect(md).not.toContain('## File Editing');
  });
  it('allows normal read tools for supplied references while restricting other repositories', () => {
    const md = generateSystemInstructions(
      makeProfile(),
      makeSession({
        referenceRepos: [{ url: 'https://github.com/org/reference', mountPath: '1-reference' }],
      }),
      'http://localhost:8080/mcp/abc12345',
      { referenceRevisions: { '1-reference': 'a'.repeat(40) } },
    );
    expect(md).toContain('`/repos/1-reference/`');
    expect(md).toContain(`launch-pinned revision: ${'a'.repeat(40)}`);
    expect(md).toContain(
      'Read these supplied snapshots directly with normal read-only file or shell tools',
    );
    expect(md).toContain('outside your worktree and the supplied reference paths');
    expect(md).not.toContain(
      'Read files from repos other than your worktree (use read_file action instead)',
    );
    expect(md).toContain('Do not modify these snapshots or change their permissions');
    const withoutReferences = generateSystemInstructions(
      makeProfile(),
      makeSession(),
      'http://localhost:8080/mcp/abc12345',
    );
    expect(withoutReferences).toContain(
      'Read files from repos other than your worktree (use read_file action instead)',
    );
  });
  it('includes pod id, profile, and task', () => {
    const md = generateSystemInstructions(
      makeProfile(),
      makeSession(),
      'http://localhost:8080/mcp/abc12345',
    );

    expect(md).toContain('Pod ID: abc12345');
    expect(md).toContain('Profile: test-profile');
    expect(md).toContain('Add dark mode');
    expect(md).toContain('<!-- BEGIN USER TASK -->');
  });

  it('requires dependency preparation to survive fresh checks-only containers', () => {
    const md = generateSystemInstructions(
      makeProfile(),
      makeSession(),
      'http://localhost:8080/mcp/abc12345',
    );
    expect(md).toContain('Reproducible validation setup');
    expect(md).toContain('fresh container without a coding agent');
    expect(md).toContain('including `/tmp`');
    expect(md).toContain('frozen project setup/build commands and declared environment');
    expect(md).toContain('call `report_blocker` with the missing prerequisite');
    expect(md).toContain(
      'do not claim fresh validation readiness, change frozen configuration or weaken the check',
    );
  });

  it('defers macOS desktop validation instead of attempting it in Linux pods', () => {
    const md = generateSystemInstructions(
      makeProfile({ testCommand: 'npm test' }),
      makeSession({ task: 'Run swift test for packages/desktop before finishing' }),
      'http://localhost:8080/mcp/abc12345',
    );

    expect(md).toContain('macOS desktop validation is host-only');
    expect(md).toContain('NEVER attempt desktop `swift test`, `xcodebuild`');
    expect(md).toContain('deferred Mac/human verification');
    expect(md).toContain('Expected host-only deferral is not an infrastructure failure');
    expect(md).toContain('DEFERRED_NATIVE_CHECKS (exit 2, not a pass)');
    expect(md).toContain('Record the exact source SHA');
    expect(md).toContain('A failed required Mac runner');
    expect(md).not.toContain('unavailable platform checks belong in report_blocker');
    expect(md).toContain('tests: `npm test`');
  });

  it.each([
    'pr',
    'branch',
  ] as const)('assigns authenticated source refresh and %s delivery to the daemon', (outputMode) => {
    const sha = 'a'.repeat(40);
    const md = generateSystemInstructions(
      makeProfile({ outputMode }),
      makeSession({
        task: 'Start on fresh main, run checks and deliver a PR',
        startCommitSha: sha,
      }),
      'http://localhost:8080/mcp/abc12345',
    );

    expect(md).toContain(`Daemon-recorded starting commit: \`${sha}\``);
    expect(md).toContain('Authenticated remote refresh is a daemon responsibility');
    expect(md).toContain('Do not attempt `git fetch`, `git pull`');
    expect(md).toContain('Missing remote credentials in the container are expected');
    expect(md).toContain('Record the actual materialized source SHA');
    expect(md).toContain('Do NOT run `git push`');
    expect(md).toContain('PR publication pending (daemon-owned)');
    expect(md).toContain('not permission to skip validation or source checks');
    expect(md).toContain('Update `report_task_summary` after recovery');
    expect(md).toContain('earlier failures remain historical');
  });

  it('does not require a starting SHA or promise publication for output-none tasks', () => {
    const md = generateSystemInstructions(
      makeProfile({ outputMode: 'none' }),
      makeSession(),
      'http://localhost:8080/mcp/abc12345',
    );

    expect(md).not.toContain('Daemon-recorded starting commit:');
    expect(md).not.toContain('PR publication pending (daemon-owned)');
    expect(md).toContain('Do NOT attempt to `git push` or create PRs');
    expect(md).toContain('Update `report_task_summary` after recovery');
  });

  it('tells agents to reference hyphenated pod ids without shortening them', () => {
    const md = generateSystemInstructions(
      makeProfile(),
      makeSession({ id: 'coloured-eagle' }),
      'http://localhost:8080/mcp/coloured-eagle',
    );

    expect(md).toContain('Pod ID: coloured-eagle');
    expect(md).toContain('use the exact full Pod ID `coloured-eagle`');
    expect(md).toContain('Include every hyphen-separated part');
  });

  it('includes MCP server URL', () => {
    const md = generateSystemInstructions(
      makeProfile(),
      makeSession(),
      'http://localhost:8080/mcp/abc12345',
    );

    expect(md).toContain('http://localhost:8080/mcp/abc12345');
    expect(md).toContain('ask_human');
    expect(md).toContain('existing locked repository dependencies are already authorized');
    expect(md).toContain('a genuinely new product library outside the authorized brief');
    expect(md).toContain('TLS bypass');
    expect(md).toContain('Linux cannot run Xcode');
    expect(md).not.toContain('You face a meaningful decision with multiple reasonable paths');
    expect(md).not.toContain('Use ask_human when uncertain rather than guessing');
    expect(md).toContain('ask_ai');
    expect(md).toContain('report_blocker');
  });

  it('includes runtime-only spec context instructions when specContextFiles exist', () => {
    const md = generateSystemInstructions(
      makeProfile(),
      makeSession({
        specContextFiles: [{ path: 'specs/demo/plan.md', content: '# Plan\n' }],
      }),
      'http://localhost:8080/mcp/abc12345',
    );

    expect(md).toContain('## Spec Context');
    expect(md).toContain('`/autopod/spec/`');
    expect(md).toContain('do not copy or commit');
  });

  it('lists source-free references and distinguishes image inspection from file delivery', () => {
    const md = generateSystemInstructions(
      makeProfile(),
      makeSession({
        inputBundle: {
          id: 'inputs-11111111-1111-4111-a111-111111111111',
          digest: 'a'.repeat(64),
          files: [
            {
              path: 'design/wireframe.png',
              mediaType: 'image/png',
              byteLength: 123,
              sha256: 'b'.repeat(64),
            },
          ],
        },
      }),
      'http://localhost:8080/mcp/abc12345',
    );
    expect(md).toContain('/autopod/inputs/files/design/wireframe.png');
    expect(md).toContain('Do not copy or commit');
    expect(md).toContain('report a blocker rather than guessing');
    expect(md).toContain('Attaching HTML does not render it');
    expect(md).toContain('code review alone is not visual-fidelity proof');
  });

  it('uses ephemeral artifact handovers for series pods', () => {
    const md = generateSystemInstructions(
      makeProfile(),
      makeSession({
        id: 'child-1',
        seriesId: 'demo-series',
        seriesName: 'Demo Series',
        dependsOnPodIds: ['parent-a', 'parent-b'],
      }),
      'http://localhost:8080/mcp/child-1',
    );

    expect(md).toContain('/autopod/artifacts/handovers/parent-a.md');
    expect(md).toContain('/autopod/artifacts/handovers/parent-b.md');
    expect(md).toContain('/autopod/artifacts/handovers/child-1.md');
    expect(md).toContain('Do not commit runtime handovers');
    expect(md).not.toContain('specs/demo-series/handovers');
  });

  it('includes profile finish prompt before report_task_summary when configured', () => {
    const md = generateSystemInstructions(
      makeProfile({
        agentDonePrompt: 'If clawpatch.ai is available in this repo, run it and address findings.',
      }),
      makeSession(),
      'http://localhost:8080/mcp/x',
    );

    const promptIndex = md.indexOf('<!-- BEGIN PROFILE AGENT DONE PROMPT -->');
    const summaryIndex = md.indexOf('Summarise before finishing');
    expect(promptIndex).toBeGreaterThan(0);
    expect(summaryIndex).toBeGreaterThan(promptIndex);
    expect(md).toContain('If clawpatch.ai is available in this repo, run it and address findings.');
  });

  it('omits profile finish prompt when not configured', () => {
    const md = generateSystemInstructions(
      makeProfile(),
      makeSession(),
      'http://localhost:8080/mcp/x',
    );

    expect(md).not.toContain('PROFILE AGENT DONE PROMPT');
  });

  it('includes build and run commands', () => {
    const md = generateSystemInstructions(
      makeProfile(),
      makeSession(),
      'http://localhost:8080/mcp/x',
    );

    expect(md).toContain('`npm run build`');
    expect(md).toContain('`npm start`');
    expect(md).toContain('/health');
  });

  it('includes validation pages when present', () => {
    const profile = makeProfile({
      smokePages: [
        {
          path: '/dashboard',
          assertions: [
            { selector: '.header', type: 'exists' },
            { selector: '.title', type: 'text_contains', value: 'Dashboard' },
          ],
        },
        { path: '/settings' },
      ],
    });

    const md = generateSystemInstructions(profile, makeSession(), 'http://localhost:8080/mcp/x');

    expect(md).toContain('## Smoke Pages');
    expect(md).toContain('- /dashboard');
    expect(md).toContain('  - exists: .header');
    expect(md).toContain('  - text_contains: .title = "Dashboard"');
    expect(md).toContain('- /settings');
  });

  it('tells contract pods to use the diff-scoped validation base ref', () => {
    const md = generateSystemInstructions(
      makeProfile(),
      makeSession({
        contract: parseSpecContract(`contract_version: 1
title: Base-sensitive fact
depends_on: []
scenarios:
  - id: capsule-gate
    given: ["a capsule-covered change"]
    when: ["validation runs"]
    then: ["the capsule gate uses the pod's own base"]
required_facts:
  - id: fact-capsule-gate
    proves: [capsule-gate]
    kind: unit-test
    artifact:
      path: tools/check-capsules.mjs
      change: update
    command: capsule check --base "$AUTOPOD_VALIDATION_BASE_REF"
human_review: []
`),
      }),
      'http://localhost:8080/mcp/x',
    );

    expect(md).toContain('$AUTOPOD_VALIDATION_BASE_REF');
    expect(md).toContain('$AUTOPOD_PR_BASE_REF');
  });

  it('emits a ToolSearch select line when an injected MCP server has toolNames', () => {
    const md = generateSystemInstructions(
      makeProfile(),
      makeSession(),
      'http://localhost:8080/mcp/x',
      {
        injectedMcpServers: [
          {
            type: 'stdio',
            name: 'serena',
            command: 'serena',
            description: 'LSP-backed semantic code navigation.',
            toolNames: ['mcp__serena__find_symbol', 'mcp__serena__find_referencing_symbols'],
          },
        ],
      },
    );

    expect(md).toContain('### serena');
    // Consolidated first-turn block appears before the per-server section
    expect(md).toContain('**On your first turn, load all tool schemas before starting work:**');
    // Both the consolidated block and the per-server reminder reference the tool names
    expect(md).toContain(
      'ToolSearch select:mcp__serena__find_symbol,mcp__serena__find_referencing_symbols',
    );
    // Per-server line uses "Load schemas:" not "First turn:"
    expect(md).toContain(
      'Load schemas: `ToolSearch select:mcp__serena__find_symbol,mcp__serena__find_referencing_symbols`',
    );
  });

  it('omits the ToolSearch select line when toolNames is missing', () => {
    const md = generateSystemInstructions(
      makeProfile(),
      makeSession(),
      'http://localhost:8080/mcp/x',
      {
        injectedMcpServers: [
          {
            type: 'stdio',
            name: 'serena',
            command: 'serena',
          },
        ],
      },
    );

    expect(md).toContain('### serena');
    expect(md).not.toContain('ToolSearch select:');
  });

  it('renders Code Navigation Rules when serena is injected', () => {
    const md = generateSystemInstructions(
      makeProfile(),
      makeSession(),
      'http://localhost:8080/mcp/x',
      {
        injectedMcpServers: [
          {
            type: 'stdio',
            name: 'serena',
            command: 'serena',
            toolNames: ['mcp__serena__find_symbol'],
          },
        ],
      },
    );

    expect(md).toContain('## Code Navigation Rules');
    expect(md).toContain(
      'Use them for symbol navigation, references, implementations, type hierarchy, and code exploration.',
    );
    expect(md).toContain('prefer the native editing tools actually exposed by your runtime');
    expect(md).toContain('Prefer built-in `Edit`, `MultiEdit` (when available), or `Write`');
    expect(md).toContain(
      'Use a semantic MCP refactor or rename tool only when the loaded schema explicitly offers one',
    );
    expect(md).toContain('Do not use Serena `replace_content` for routine text edits');
    expect(md).toContain('mcp__serena__find_symbol');
    expect(md).toContain('mcp__serena__find_referencing_symbols');
    // roslyn rows must be absent when only serena is active
    expect(md).not.toContain('mcp__roslyn-codelens__find_implementations');
    // Section appears before Operating Environment
    expect(md.indexOf('## Code Navigation Rules')).toBeLessThan(
      md.indexOf('## Operating Environment'),
    );
  });

  it('renders Code Navigation Rules with roslyn rows when roslyn-codelens is injected', () => {
    const md = generateSystemInstructions(
      makeProfile(),
      makeSession(),
      'http://localhost:8080/mcp/x',
      {
        injectedMcpServers: [
          {
            type: 'stdio',
            name: 'roslyn-codelens',
            command: 'roslyn-codelens-mcp',
            toolNames: ['mcp__roslyn-codelens__find_implementations'],
          },
        ],
      },
    );

    expect(md).toContain('## Code Navigation Rules');
    expect(md).toContain('mcp__roslyn-codelens__find_implementations');
    expect(md).toContain('mcp__roslyn-codelens__get_di_registrations');
    // serena rows must be absent when only roslyn is active
    expect(md).not.toContain('mcp__serena__find_symbol');
  });

  it('omits Code Navigation Rules when no code-intel servers are injected', () => {
    const md = generateSystemInstructions(
      makeProfile(),
      makeSession(),
      'http://localhost:8080/mcp/x',
      {
        injectedMcpServers: [
          {
            type: 'http',
            name: 'some-other-mcp',
            url: 'http://localhost:9000/mcp',
          },
        ],
      },
    );

    expect(md).not.toContain('## Code Navigation Rules');
  });

  it('omits Code Navigation Rules when no servers are injected', () => {
    const md = generateSystemInstructions(
      makeProfile(),
      makeSession(),
      'http://localhost:8080/mcp/x',
    );
    expect(md).not.toContain('## Code Navigation Rules');
  });

  it('omits validation pages section when empty', () => {
    const md = generateSystemInstructions(
      makeProfile(),
      makeSession(),
      'http://localhost:8080/mcp/x',
    );
    expect(md).not.toContain('## Smoke Pages');
  });

  it('includes custom instructions when present', () => {
    const profile = makeProfile({
      customInstructions: 'Always use TypeScript strict mode.',
    });

    const md = generateSystemInstructions(profile, makeSession(), 'http://localhost:8080/mcp/x');

    expect(md).toContain('## Custom Instructions');
    expect(md).toContain('Always use TypeScript strict mode.');
  });

  it('omits custom instructions section when null', () => {
    const md = generateSystemInstructions(
      makeProfile(),
      makeSession(),
      'http://localhost:8080/mcp/x',
    );
    expect(md).not.toContain('## Custom Instructions');
  });

  it('renders ## Handoff section between brief and the rest when handoffContext is set', () => {
    const md = generateSystemInstructions(
      makeProfile(),
      makeSession({
        handoffContext:
          "You're picking up after a human-driven session.\n\n### Human instructions\nfinish wiring tab Y",
      }),
      'http://localhost:8080/mcp/x',
    );

    expect(md).toContain('## Handoff');
    expect(md).toContain('<!-- BEGIN HANDOFF CONTEXT -->');
    expect(md).toContain('<!-- END HANDOFF CONTEXT -->');
    expect(md).toContain('finish wiring tab Y');

    const briefIdx = md.indexOf('## Brief');
    const handoffIdx = md.indexOf('## Handoff');
    expect(briefIdx).toBeGreaterThan(-1);
    expect(handoffIdx).toBeGreaterThan(briefIdx);
  });

  it('omits ## Handoff section when handoffContext is null', () => {
    const md = generateSystemInstructions(
      makeProfile(),
      makeSession(),
      'http://localhost:8080/mcp/x',
    );
    expect(md).not.toContain('## Handoff');
    expect(md).not.toContain('<!-- BEGIN HANDOFF CONTEXT -->');
  });

  it('references the protected provider handoff for continued attempts', () => {
    const md = generateSystemInstructions(
      makeProfile(),
      makeSession({
        providerAttempts: [
          {
            podId: 'abc12345',
            ordinal: 1,
            provider: 'anthropic',
            providerAccountId: 'source',
            runtime: 'claude',
            model: 'opus',
            profileReference: 'snapshot',
            nativeSessionId: 'native-1',
            startedAt: '2026-01-01T00:00:00Z',
            endedAt: '2026-01-01T01:00:00Z',
            outcome: 'quota_exhausted',
            classification: {
              category: 'quota_exhausted',
              definitive: true,
              sanitizedMessage: 'Provider quota exhausted',
            },
            inputTokens: 10,
            outputTokens: 5,
            costUsd: 0.1,
            handoffReference: '.autopod/provider-failover.md',
          },
          {
            podId: 'abc12345',
            ordinal: 2,
            provider: 'openai',
            providerAccountId: 'target',
            runtime: 'codex',
            model: 'gpt-next',
            profileReference: 'snapshot-2',
            nativeSessionId: null,
            startedAt: '2026-01-01T01:00:01Z',
            endedAt: null,
            outcome: null,
            classification: null,
            inputTokens: 0,
            outputTokens: 0,
            costUsd: 0,
            handoffReference: null,
          },
        ],
      }),
      'http://localhost:8080/mcp/x',
    );

    expect(md).toContain('## Provider continuation');
    expect(md).toContain('/workspace/.autopod/provider-failover.md');
  });

  it('does not advertise a completed historical provider handoff', () => {
    const sourceAttempt = {
      podId: 'abc12345',
      ordinal: 1,
      provider: 'anthropic' as const,
      providerAccountId: 'source',
      runtime: 'claude' as const,
      model: 'opus',
      profileReference: 'snapshot',
      nativeSessionId: 'native-1',
      startedAt: '2026-01-01T00:00:00Z',
      endedAt: '2026-01-01T01:00:00Z',
      outcome: 'quota_exhausted' as const,
      classification: null,
      inputTokens: 10,
      outputTokens: 5,
      costUsd: 0.1,
      handoffReference: '.autopod/provider-failover.md',
    };
    const md = generateSystemInstructions(
      makeProfile(),
      makeSession({
        providerAttempts: [
          sourceAttempt,
          {
            ...sourceAttempt,
            ordinal: 2,
            startedAt: '2026-01-01T01:00:01Z',
            endedAt: '2026-01-01T02:00:00Z',
            outcome: 'completed',
            handoffReference: null,
          },
        ],
      }),
      'http://localhost:8080/mcp/x',
    );

    expect(md).not.toContain('## Provider continuation');
    expect(md).not.toContain('/workspace/.autopod/provider-failover.md');
  });

  it('includes validate_in_browser tool in MCP tools list', () => {
    const md = generateSystemInstructions(
      makeProfile(),
      makeSession(),
      'http://localhost:8080/mcp/x',
    );
    expect(md).toContain('validate_in_browser');
  });

  it('includes guidelines', () => {
    const md = generateSystemInstructions(
      makeProfile(),
      makeSession(),
      'http://localhost:8080/mcp/x',
    );

    expect(md).toContain('## Guidelines');
    expect(md).toContain('Commit after every meaningful, reviewable unit of work');
    expect(md).toContain('Do NOT modify configuration files');
    expect(md).toContain('Self-review your diff');
    expect(md).toContain('Read files you are about to change with a native file-read tool');
  });

  it('lists configured commands as optional scope references', () => {
    const md = generateSystemInstructions(
      makeProfile({
        buildCommand: 'npm run build',
        testCommand: 'npm test',
        lintCommand: 'biome check .',
      }),
      makeSession(),
      'http://localhost:8080/mcp/x',
    );

    expect(md).toContain('not a mandatory pre-completion checklist');
    expect(md).toContain('lint: `biome check .`');
    expect(md).toContain('build: `npm run build`');
    expect(md).toContain('tests: `npm test`');
  });

  it('distinguishes configured checks from bare shell checks without exposing build variables', () => {
    const md = generateSystemInstructions(
      makeProfile({
        buildCommand: 'npm run build',
        testCommand: 'npm test',
        buildEnv: { PI_PACKAGE_ROOT: '/tmp/private-fixture-root', AUTH: 'sentinel-build-value' },
      }),
      makeSession(),
      'http://localhost:8080/mcp/x',
    );

    const buildAndRun = md.split('## Build & Run')[1]?.split('\n## ')[0];
    expect(buildAndRun).toContain('Test: `npm test`');
    expect(buildAndRun).toContain('a bare agent shell does not necessarily inherit');
    expect(buildAndRun).toContain('Use `validate_locally` for fixed configured phases');

    const reference = md.split('**Configured command reference**')[1]?.split('**Self-review')[0];
    expect(reference).toContain('Use `validate_locally` when a configured phase needs');
    expect(reference).toContain('fixed phases, not arbitrary commands or Facts');
    expect(reference).toContain('For targeted shell checks, use the repository’s documented setup');
    expect(md).not.toContain('/tmp/private-fixture-root');
    expect(md).not.toContain('sentinel-build-value');
    expect(md).not.toContain('PI_PACKAGE_ROOT');
  });

  it.each([
    'artifact',
    'none',
  ] as const)('gives private %s research a closeout contract without code delivery instructions', (outputMode) => {
    const md = generateSystemInstructions(
      makeProfile({ outputMode, buildEnv: { PRIVATE: 'sentinel-build-value' } }),
      makeSession({
        completionPolicy: 'accept-findings',
        task: 'Run the probe once and save private findings only. No code changes or PR.',
      }),
      'http://localhost:8080/mcp/x',
    );
    expect(md).toContain('report_task_summary` even if a probe fails');
    expect(md).toContain('Final chat text and a report file do not replace the stored summary');
    expect(md).toContain('Leave the report uncommitted');
    expect(md).toContain('A bare agent shell may not inherit the scoped environment');
    expect(md).toContain('Human acceptance acknowledges receipt');
    expect(md).not.toContain('Before calling `report_task_summary`, commit');
    expect(md).not.toContain('git add -A');
    expect(md).not.toContain('**Run `pre_submit_review`');
    expect(md).not.toContain('**Independent daemon acceptance**');
    expect(md).not.toContain('sentinel-build-value');
  });

  it('mentions buildWorkDir when set so the agent runs commands in the right place', () => {
    const md = generateSystemInstructions(
      makeProfile({ buildCommand: 'npm run build', buildWorkDir: 'apps/web' }),
      makeSession(),
      'http://localhost:8080/mcp/x',
    );

    expect(md).toContain('run from `/workspace/apps/web`');
  });

  it('uses affected-work guidance when no commands are configured', () => {
    const md = generateSystemInstructions(
      makeProfile({ buildCommand: null, testCommand: null, lintCommand: null }),
      makeSession(),
      'http://localhost:8080/mcp/x',
    );

    expect(md).toContain('No profile lint/build/test commands are configured');
    expect(md).toContain('choose meaningful checks for the affected work');
    expect(md).not.toContain('Run pre-completion checks');
  });

  it('describes independent configured enabled gates', () => {
    const md = generateSystemInstructions(
      makeProfile(),
      makeSession(),
      'http://localhost:8080/mcp/x',
    );

    expect(md).toContain('the daemon runs its configured enabled validation gates');
    expect(md).not.toContain('Validation is automatic');
  });

  it.each([
    {},
    { lintCommand: 'npm run lint', buildCommand: 'npm run build', testCommand: 'npm test' },
    { buildCommand: null, testCommand: null, lintCommand: null },
    { buildWorkDir: 'apps/web' },
    { outputMode: 'artifact' as const },
    {
      outputMode: 'artifact' as const,
      buildCommand: null,
      testCommand: null,
      lintCommand: null,
    },
  ])('keeps affected-work verification consistent for %j', (overrides) => {
    const md = generateSystemInstructions(
      makeProfile(overrides),
      makeSession(),
      'http://localhost:8080/mcp/x',
    );
    expect(md).toContain('smallest meaningful tests/checks');
    expect(md).toContain('changed behavior, affected dependencies and contracts');
    expect(md).toContain('Broaden verification for shared interfaces, migrations');
    expect(md).toContain('dependency/build configuration changes or uncertain impact');
    expect(md).toContain('documentation-only or non-code artifacts');
    expect(md).toContain('Explicit task and contract checks still apply');
    expect(md).toContain('configured preparation and the supported build path');
    expect(md).toContain('Report exact commands, results, scope rationale and deferred checks');
    expect(md).toContain('never conceal known failures or relabel them as passes');
    expect(md).toContain('Run relevant Linux-compatible checks for affected work');
    expect(md).toContain('deferred Mac/human verification');
    expect(md).toContain('`report_task_summary.deferredChecks`, not `report_blocker`');
    expect(md).toContain('Omission or an empty list does not resolve a check');
    expect(md).not.toContain('unavailable platform checks belong in report_blocker');
    if (overrides.outputMode === 'artifact') {
      expect(md).toContain('A fallback path does not satisfy a mandatory exact-path contract');
    }
    if (overrides.outputMode !== 'artifact') {
      expect(md).toContain('after relevant self-checks and diff self-review');
      expect(md).toContain('a successful `validate_locally` call is not required');
    }
    expect(md).toContain('Worker self-checks do not replace or disable those gates');
    expect(md).not.toContain('Run pre-completion checks');
    expect(md).not.toContain('Always run the pre-completion checks');
    expect(md).not.toContain('Ensure the build passes before completing');
    expect(md).not.toContain('Run the configured Linux-compatible profile checks normally');
    expect(md).not.toContain('the system independently re-runs build, tests');
    expect(md).not.toContain('No build or validation will run');
  });

  it('mentions pre_submit_review in guidelines', () => {
    const md = generateSystemInstructions(
      makeProfile(),
      makeSession(),
      'http://localhost:8080/mcp/x',
    );

    expect(md).toContain('pre_submit_review');
  });

  it('describes the bounded pre-submit review loop', () => {
    const md = generateSystemInstructions(
      makeProfile(),
      makeSession(),
      'http://localhost:8080/mcp/x',
    );

    expect(md).toContain('At most two fresh critic executions');
    expect(md).toContain('unchanged-diff cache hits and no-diff skips do not spend');
    expect(md).toContain('finish for independent daemon validation');
  });

  it('includes advisor section when advisor is enabled', () => {
    const profile = makeProfile({
      escalation: {
        askHuman: true,
        askAi: { enabled: true, model: 'sonnet', maxCalls: 5 },
        advisor: { enabled: true },
        autoPauseAfter: 3,
        humanResponseTimeout: 3600,
      },
    });

    const md = generateSystemInstructions(profile, makeSession(), 'http://localhost:8080/mcp/x');

    expect(md).toContain('## AI Advisor');
    expect(md).toContain('ask_ai');
    expect(md).toContain('Before writing complex logic');
    expect(md).toContain('Before completing the task');
  });

  it('omits advisor section when advisor is disabled', () => {
    const md = generateSystemInstructions(
      makeProfile(),
      makeSession(),
      'http://localhost:8080/mcp/x',
    );
    expect(md).not.toContain('## AI Advisor');
  });

  it('includes injected skills section with descriptions', () => {
    const md = generateSystemInstructions(
      makeProfile(),
      makeSession(),
      'http://localhost:8080/mcp/x',
      {
        injectedSkills: [
          {
            name: 'review',
            source: { type: 'local', path: '/s/r.md' },
            description: 'Review PR changes',
          },
          { name: 'deploy', source: { type: 'github', repo: 'org/skills' } },
        ],
      },
    );

    expect(md).toContain('## Available Skills');
    expect(md).toContain('`/review` — Review PR changes');
    expect(md).toContain('`/deploy`');
    // deploy has no description so no dash after it
    expect(md).not.toContain('`/deploy` —');
  });

  it('omits skills section when no skills injected', () => {
    const md = generateSystemInstructions(
      makeProfile(),
      makeSession(),
      'http://localhost:8080/mcp/x',
    );
    expect(md).not.toContain('## Available Skills');
  });

  it('includes PIM groups section when pod has pimGroups', () => {
    const md = generateSystemInstructions(
      makeProfile(),
      makeSession({
        pimGroups: [
          {
            groupId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
            displayName: 'Log Analytics Reader',
            justification: 'Read production logs',
          },
          {
            groupId: 'ffffffff-1111-2222-3333-444444444444',
          },
        ],
      }),
      'http://localhost:8080/mcp/x',
    );
    expect(md).toContain('## Azure PIM Groups');
    expect(md).toContain('aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee');
    expect(md).toContain('Log Analytics Reader');
    expect(md).toContain('Read production logs');
    expect(md).toContain('ffffffff-1111-2222-3333-444444444444');
    expect(md).toContain('not as a workaround');
  });

  it('omits PIM groups section when pimGroups is null', () => {
    const md = generateSystemInstructions(
      makeProfile(),
      makeSession({ pimGroups: null }),
      'http://localhost:8080/mcp/x',
    );
    expect(md).not.toContain('## Azure PIM Groups');
  });

  it('omits PIM groups section when pimGroups is empty array', () => {
    const md = generateSystemInstructions(
      makeProfile(),
      makeSession({ pimGroups: [] }),
      'http://localhost:8080/mcp/x',
    );
    expect(md).not.toContain('## Azure PIM Groups');
  });

  describe('network policy instructions', () => {
    it('restricts network access when policy is enabled without replaceDefaults', () => {
      const md = generateSystemInstructions(
        makeProfile({
          networkPolicy: {
            enabled: true,
            mode: 'restricted',
            allowedHosts: [],
            replaceDefaults: false,
          },
        }),
        makeSession(),
        'http://localhost:8080/mcp/x',
      );
      expect(md).toContain('restricted to package registries');
      expect(md).toContain('action tools');
    });

    it('dynamically describes GitHub coverage when GitHub action groups are enabled', () => {
      const md = generateSystemInstructions(
        makeProfile({
          networkPolicy: {
            enabled: true,
            mode: 'restricted',
            allowedHosts: [],
            replaceDefaults: false,
          },
        }),
        makeSession(),
        'http://localhost:8080/mcp/x',
        {
          availableActions: [
            {
              name: 'read_issue',
              description: 'Read a GitHub issue',
              group: 'github-issues',
              params: { repo: { type: 'string', required: true, description: 'repo' } },
            },
            {
              name: 'read_pr',
              description: 'Read a GitHub PR',
              group: 'github-prs',
              params: { repo: { type: 'string', required: true, description: 'repo' } },
            },
          ],
        },
      );
      expect(md).toContain('GitHub issues, PRs');
      expect(md).toContain('MUST use these MCP action tools');
      expect(md).toContain('Do not use WebFetch, curl, gh CLI');
    });

    it('lists action tools in the same Tools bullet list as escalation tools', () => {
      const md = generateSystemInstructions(
        makeProfile(),
        makeSession(),
        'http://localhost:8080/mcp/x',
        {
          availableActions: [
            {
              name: 'read_issue',
              description: 'Read a GitHub issue',
              group: 'github-issues',
              params: { repo: { type: 'string', required: true, description: 'repo' } },
            },
          ],
        },
      );
      // Action tools should be in the same bullet list as escalation tools
      expect(md).toContain('  - read_issue — Read a GitHub issue');
      // Should appear after the escalation tools
      expect(md).toContain('  - ask_human');
      // No separate sub-header
      expect(md).not.toContain('Action tools');
    });

    it('dynamically describes ADO coverage when ado-workitems group is enabled', () => {
      const md = generateSystemInstructions(
        makeProfile(),
        makeSession(),
        'http://localhost:8080/mcp/x',
        {
          availableActions: [
            {
              name: 'read_workitem',
              description: 'Read an ADO work item',
              group: 'ado-workitems',
              params: { id: { type: 'number', required: true, description: 'Work item ID' } },
            },
          ],
        },
      );
      expect(md).toContain('ADO work items');
      expect(md).toContain('MUST use these MCP action tools');
    });

    it('dynamically describes ADO PR and code coverage when ado-prs and ado-code groups are enabled', () => {
      const md = generateSystemInstructions(
        makeProfile(),
        makeSession(),
        'http://localhost:8080/mcp/x',
        {
          availableActions: [
            {
              name: 'ado_read_pr',
              description: 'Read an ADO pull request',
              group: 'ado-prs',
              params: { id: { type: 'number', required: true, description: 'PR ID' } },
            },
            {
              name: 'ado_read_file',
              description: 'Read a file from ADO',
              group: 'ado-code',
              params: { path: { type: 'string', required: true, description: 'File path' } },
            },
          ],
        },
      );
      expect(md).toContain('ADO PRs, code');
      expect(md).toContain('MUST use these MCP action tools');
      expect(md).toContain('dev.azure.com');
    });

    it('describes deploy coverage and surfaces env vars + allowedScripts when deploy group is enabled', () => {
      const md = generateSystemInstructions(
        makeProfile({
          deployment: {
            enabled: true,
            env: { ACR_NAME: 'myregistry', AZURE_RG: '$DAEMON:RG_NAME' },
            allowedScripts: ['infra/azure/acr-deploy.sh'],
          },
        }),
        makeSession(),
        'http://localhost:8080/mcp/x',
        {
          availableActions: [
            {
              name: 'run_deploy_script',
              description: 'Run a deploy script',
              group: 'deploy',
              params: {
                script_path: { type: 'string', required: true, description: 'Path' },
              },
            },
          ],
        },
      );
      expect(md).toContain('Deployment scripts');
      expect(md).toContain('### Deployment — Pre-configured');
      expect(md).toContain('`ACR_NAME`');
      expect(md).toContain('`AZURE_RG`');
      expect(md).toContain('`infra/azure/acr-deploy.sh`');
      expect(md).toContain('do NOT try to read them from the container env');
    });

    it('omits deploy details section when deploy group is enabled but profile.deployment is not', () => {
      const md = generateSystemInstructions(
        makeProfile({ deployment: null }),
        makeSession(),
        'http://localhost:8080/mcp/x',
        {
          availableActions: [
            {
              name: 'run_deploy_script',
              description: 'Run a deploy script',
              group: 'deploy',
              params: {
                script_path: { type: 'string', required: true, description: 'Path' },
              },
            },
          ],
        },
      );
      expect(md).toContain('Deployment scripts');
      expect(md).not.toContain('### Deployment — Pre-configured');
    });

    it('uses generic phrasing for custom action groups', () => {
      const md = generateSystemInstructions(
        makeProfile(),
        makeSession(),
        'http://localhost:8080/mcp/x',
        {
          availableActions: [
            {
              name: 'my_tool',
              description: 'Custom tool',
              group: 'custom',
              params: { q: { type: 'string', required: true, description: 'query' } },
            },
          ],
        },
      );
      expect(md).toContain('Action tools are available on the Escalation MCP server');
      expect(md).not.toContain('MUST use these MCP action tools for these domains');
    });

    it('mentions WebFetch constraint for research pods with explicit allowed hosts', () => {
      const md = generateSystemInstructions(
        makeProfile({
          networkPolicy: {
            enabled: true,
            mode: 'restricted',
            allowedHosts: ['docs.example.com'],
            replaceDefaults: true,
          },
        }),
        makeSession(),
        'http://localhost:8080/mcp/x',
      );
      expect(md).toContain('Only WebFetch/curl to the allowed domains');
      expect(md).toContain('docs.example.com');
    });
  });

  describe('resource ceiling', () => {
    it.each([
      [4, 'L · 2 vCPU · 4 GiB RAM · 40 GiB disk'],
      [8, 'XL · 4 vCPU · 8 GiB RAM · 80 GiB disk'],
      [16, '2XL · 8 vCPU · 16 GiB RAM · 160 GiB disk'],
      [32, '3XL · 16 vCPU · 32 GiB RAM · 320 GiB disk'],
    ])('states the selected %s GiB sandbox bundle as the hard ceiling', (memoryGb, label) => {
      const md = generateSystemInstructions(
        makeProfile({ executionTarget: 'sandbox', containerMemoryGb: memoryGb }),
        makeSession({ executionTarget: 'sandbox' }),
        'http://localhost:8080/mcp/x',
      );
      expect(md).toContain('### Resources');
      expect(md).toContain(`Container resources: **${label}** (fixed sandbox bundle)`);
      expect(md).toContain('per-repository opt-in selected before launch');
      expect(md).not.toContain('largest tier this execution target offers');
      expect(md).toContain('Array buffer allocation failed');
      expect(md).toContain('Serialize install, typecheck, build, test and browser workloads');
      expect(md).toContain('prefer a repository-owned serial verifier');
      expect(md).toContain('A kill alone does not prove OOM');
    });

    it('describes an omitted sandbox size as the default bundle, never the 10 GB Docker default', () => {
      const md = generateSystemInstructions(
        makeProfile({ executionTarget: 'sandbox', containerMemoryGb: null }),
        makeSession({ executionTarget: 'sandbox' }),
        'http://localhost:8080/mcp/x',
      );
      expect(md).toContain("the daemon's default sandbox bundle");
      expect(md).not.toContain('10 GB');
      expect(md).not.toContain('2XL · 8 vCPU · 16 GiB RAM · 160 GiB disk**');
    });

    it('states the requested ceiling on docker without a clamp warning', () => {
      const md = generateSystemInstructions(
        makeProfile({ executionTarget: 'local', containerMemoryGb: 10 }),
        makeSession({ executionTarget: 'local' }),
        'http://localhost:8080/mcp/x',
      );
      expect(md).toContain('Container memory limit: **10 GB**');
      expect(md).not.toContain('largest tier this execution target offers');
      expect(md).not.toContain('Do not trust the profile');
    });

    it('omits the section when docker imposes no limit', () => {
      const md = generateSystemInstructions(
        makeProfile({ executionTarget: 'local', containerMemoryGb: 0 }),
        makeSession({ executionTarget: 'local' }),
        'http://localhost:8080/mcp/x',
      );
      expect(md).not.toContain('### Resources');
    });
  });

  describe('relevant memory', () => {
    function makeMemory(overrides: Partial<MemoryEntry>): MemoryEntry {
      return {
        id: 'mem1',
        scope: 'global',
        scopeId: null,
        path: '/conventions/test.md',
        content: 'Full content that should not appear in the index.',
        contentSha256: 'abc123',
        rationale: null,
        kind: null,
        tags: [],
        appliesWhen: null,
        avoidWhen: null,
        confidence: null,
        sourceEvidence: [],
        impactSummary: null,
        version: 1,
        approved: true,
        createdByPodId: null,
        createdAt: '2026-01-01T00:00:00Z',
        updatedAt: '2026-01-01T00:00:00Z',
        ...overrides,
      };
    }

    it('omits memory section when no memories provided', () => {
      const md = generateSystemInstructions(
        makeProfile(),
        makeSession(),
        'http://localhost:8080/mcp/x',
      );
      expect(md).not.toContain('## Available Memory');
      expect(md).not.toContain('## Relevant Memory');
    });

    it('omits memory section when relevantMemories is empty array', () => {
      const md = generateSystemInstructions(
        makeProfile(),
        makeSession(),
        'http://localhost:8080/mcp/x',
        { relevantMemories: [] },
      );
      expect(md).not.toContain('## Relevant Memory');
    });

    it('renders selected memory content and reviewer rationale', () => {
      const md = generateSystemInstructions(
        makeProfile(),
        makeSession(),
        'http://localhost:8080/mcp/x',
        {
          relevantMemories: [
            {
              memory: makeMemory({
                id: 'mem-abc',
                scope: 'global',
                path: '/conventions/commits.md',
                content: 'This is the full content of the commits convention.',
              }),
              relevanceReason: 'The task changes commit generation.',
            },
            {
              memory: makeMemory({
                id: 'mem-def',
                scope: 'profile',
                scopeId: 'test-profile',
                path: '/patterns/auth-flow.md',
                content: 'Detailed auth flow documentation here.',
              }),
              relevanceReason: 'The requested auth work touches this flow.',
            },
          ],
        },
      );

      expect(md).toContain('## Relevant Memory');
      expect(md).not.toContain('## Available Memory');
      expect(md).toContain('### /conventions/commits.md');
      expect(md).toContain('- ID: mem-abc');
      expect(md).toContain('- Why this matters now: The task changes commit generation.');
      expect(md).toContain('This is the full content of the commits convention.');
      expect(md).toContain('Detailed auth flow documentation here.');
    });

    it('renders at most the already selected memories and no old omitted-count index', () => {
      const relevantMemories = Array.from({ length: 5 }, (_, i) => ({
        memory: makeMemory({
          id: `mem-${i}`,
          path: `/entry-${i}.md`,
          content: `Memory content ${i}`,
        }),
        relevanceReason: `Reason ${i}`,
      }));

      const md = generateSystemInstructions(
        makeProfile(),
        makeSession(),
        'http://localhost:8080/mcp/x',
        { relevantMemories },
      );

      expect(md).toContain('## Relevant Memory');
      expect(md).not.toContain('more available');
      const entryLines = md.split('\n').filter((l) => l.startsWith('- /entry-'));
      expect(entryLines).toHaveLength(0);
      const headings = md.split('\n').filter((l) => l.startsWith('### /entry-'));
      expect(headings).toHaveLength(5);
    });

    it('surfaces reviewer ranking fallback reasons', () => {
      const md = generateSystemInstructions(
        makeProfile(),
        makeSession(),
        'http://localhost:8080/mcp/x',
        {
          relevantMemories: [
            {
              memory: makeMemory({ id: 'mem1', path: '/one.md', content: 'Remember this.' }),
              relevanceReason: 'Reviewer ranking unavailable; deterministic fallback selected it.',
            },
          ],
          memoryUnavailableReason: 'reviewer_model_failed: timeout',
        },
      );

      expect(md).toContain('## Relevant Memory');
      expect(md).toContain('Reviewer ranking was unavailable (reviewer_model_failed: timeout)');
    });
  });
});
