import { ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import type {
  AgentEscalationEvent,
  AgentEvent,
  EscalationRequest,
  Profile,
  Runtime,
  RuntimeType,
  ScheduledJob,
  StackTemplate,
  ValidationResult,
} from '@autopod/shared';
import Database from 'better-sqlite3';
import pino from 'pino';
import { vi } from 'vitest';
import {
  detachLegacyPodProfile,
  detachLegacyScheduledProfile,
  detachLegacyWatchedProfile,
} from '../db/detach-legacy-profile.js';
import { registerRetainedPathFunctions } from '../db/retained-path-functions.js';
import type {
  ContainerManager,
  RuntimeRegistry,
  ValidationEngine,
  WorktreeManager,
} from '../interfaces/index.js';
import type {
  BranchPublicationOptions,
  BranchPublicationReceipt,
  MergeBranchConfig,
} from '../interfaces/worktree-manager.js';
import type { EscalationRepository } from '../pods/escalation-repository.js';
import { createEscalationRepository } from '../pods/escalation-repository.js';
import type { EventBus } from '../pods/event-bus.js';
import { createEventBus } from '../pods/event-bus.js';
import { createEventRepository } from '../pods/event-repository.js';
import type { FixFeedbackRepository } from '../pods/fix-feedback-repository.js';
import { createFixFeedbackRepository } from '../pods/fix-feedback-repository.js';
import type { NudgeRepository } from '../pods/nudge-repository.js';
import { createNudgeRepository } from '../pods/nudge-repository.js';
import type { PodManagerDependencies } from '../pods/pod-manager.js';
import type { PodRepository } from '../pods/pod-repository.js';
import { createPodRepository } from '../pods/pod-repository.js';
import type { ProfileStore } from '../profiles/index.js';
import { createScheduledJobRepository } from '../scheduled-jobs/scheduled-job-repository.js';
import { createScheduledJobTemplateRepository } from '../scheduled-jobs/scheduled-job-template-repository.js';

/** Worker double: exercise the real inbox read/ack protocol, never controller auto-ack. */
export function collectAndAcknowledgeGuidance(repo: NudgeRepository, podId: string) {
  const delivery = repo.readPending(podId);
  if (delivery) repo.acknowledgeDelivery(podId, delivery.deliveryId);
  return delivery;
}

/** Synthetic transport evidence for lifecycle tests; real Git coverage is separate. */
/** Synthetic provider evidence for local lifecycle fixtures, never live provider proof. */
export async function mockPrMerge(
  config: import('../interfaces/pr-manager.js').MergePrConfig,
): Promise<import('../interfaces/pr-manager.js').MergePrResult> {
  config.onPrepared?.();
  return {
    merged: true,
    autoMergeScheduled: false,
    ...(config.expectedHeadSha && config.expectedTarget
      ? {
          source: {
            headSha: config.expectedHeadSha,
            target: { ...config.expectedTarget },
            observedAt: new Date().toISOString(),
          },
        }
      : {}),
  };
}
export async function mockSourceSnapshot(_worktreePath: string, branch: string) {
  return { branch, commitSha: 'a'.repeat(40), treeSha: 'b'.repeat(40), worktreeClean: true };
}

export async function mockBranchPublication(
  _worktreePath: string,
  branch: string,
  options?: BranchPublicationOptions,
): Promise<BranchPublicationReceipt> {
  const receipt: BranchPublicationReceipt = {
    branch,
    repository: options?.expectedRepository?.replace(/\.git$/, '') ?? 'https://github.com/org/repo',
    commitSha: 'a'.repeat(40),
    treeSha: 'b'.repeat(40),
    remoteRef: `refs/heads/${branch}`,
    observedRemoteCommitSha: 'a'.repeat(40),
    worktreeClean: true,
    observedAt: '2026-09-07T12:00:00Z',
  };
  options?.onPrepared?.(receipt);
  return receipt;
}

export async function mockFixBranchPublication(
  worktreePath: string,
  branch: string,
  options?: BranchPublicationOptions,
): Promise<BranchPublicationReceipt> {
  const receipt = {
    ...(await mockBranchPublication(worktreePath, branch, { ...options, onPrepared: undefined })),
    commitSha: 'c'.repeat(40),
    treeSha: 'd'.repeat(40),
    observedRemoteCommitSha: 'c'.repeat(40),
  };
  options?.onPrepared?.(receipt);
  return receipt;
}

export async function mockCommittedPublication(
  config: MergeBranchConfig,
): Promise<BranchPublicationReceipt> {
  return mockBranchPublication(config.worktreePath, config.targetBranch, config);
}

export const logger = pino({ level: 'silent' });

// ---------------------------------------------------------------------------
// Database
// ---------------------------------------------------------------------------

let testDbTemplate: Buffer | undefined;

/** Each caller owns a fresh database; only the empty, fully migrated image is cached. */
export function createTestDb(): Database.Database {
  if (!testDbTemplate) {
    const migrated = createMigratedTestDb();
    try {
      testDbTemplate = migrated.serialize();
    } finally {
      migrated.close();
    }
  }
  const db = new Database(Buffer.from(testDbTemplate));
  registerRetainedPathFunctions(db);
  // Foreign-key enforcement belongs to the connection, not the serialized image.
  db.pragma('foreign_keys = ON');
  return db;
}

/** Uncached migration path, also used to verify template/schema equivalence. */
export function createMigratedTestDb(throughVersion = Number.POSITIVE_INFINITY): Database.Database {
  const db = new Database(':memory:');
  registerRetainedPathFunctions(db);
  db.pragma('foreign_keys = ON');

  const migrationsDir = path.join(__dirname, '..', 'db', 'migrations');
  const files = fs
    .readdirSync(migrationsDir)
    .filter((f) => f.endsWith('.sql') && Number(f.split('_')[0]) <= throughVersion)
    .sort();
  for (const file of files) {
    const sql = fs.readFileSync(path.join(migrationsDir, file), 'utf-8');
    if (
      file === '194_detach_legacy_pod_profile.sql' ||
      file === '198_scheduled_launch_selection.sql' ||
      file === '200_issue_watcher_bindings.sql'
    ) {
      db.pragma('foreign_keys = OFF');
      try {
        db.transaction(() => {
          if (file === '194_detach_legacy_pod_profile.sql') detachLegacyPodProfile(db);
          else if (file === '200_issue_watcher_bindings.sql') {
            detachLegacyWatchedProfile(db);
            db.exec(sql);
          } else {
            detachLegacyScheduledProfile(db);
            db.exec(sql);
          }
        })();
      } finally {
        db.pragma('foreign_keys = ON');
      }
      continue;
    }
    // Like the production runner, let SQLite parse ordinary scripts (including
    // semicolons inside comments and triggers). Split only marked repair SQL.
    if (!/--\s*@allow-duplicate-columns/i.test(sql)) {
      db.exec(sql);
      continue;
    }
    // Split multi-statement migrations and tolerate "duplicate column" errors
    // that arise from 001_initial.sql already having columns that later
    // ALTER TABLE migrations re-add.
    const statements = sql
      .split(';')
      .map((s) => s.trim())
      .filter(Boolean);
    const needsFkDisabled = /PRAGMA\s+foreign_keys\s*=\s*OFF/i.test(sql);
    if (needsFkDisabled) db.pragma('foreign_keys = OFF');
    for (const stmt of statements) {
      try {
        db.exec(`${stmt};`);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : '';
        if (!msg.includes('duplicate column name')) throw err;
      }
    }
    if (needsFkDisabled) db.pragma('foreign_keys = ON');
  }
  return db;
}

export function insertTestProfile(
  db: Database.Database,
  overrides: { name?: string; maxValidationAttempts?: number; runtime?: string } = {},
) {
  const name = overrides.name ?? 'test-profile';
  const maxValidationAttempts = overrides.maxValidationAttempts ?? 3;

  db.prepare(`
    INSERT INTO profiles (
      name, repo_url, default_branch, template, build_command, start_command,
      health_path, health_timeout, validation_pages, max_validation_attempts,
      default_model, default_runtime, escalation_config
    ) VALUES (
      @name, @repoUrl, @defaultBranch, @template, @buildCommand, @startCommand,
      @healthPath, @healthTimeout, @validationPages, @maxValidationAttempts,
      @defaultModel, @defaultRuntime, @escalationConfig
    )
  `).run({
    name,
    repoUrl: 'https://github.com/org/repo',
    defaultBranch: 'main',
    template: 'node22',
    buildCommand: 'npm run build',
    startCommand: 'npm start',
    healthPath: '/health',
    healthTimeout: 120,
    validationPages: '[]',
    maxValidationAttempts,
    defaultModel: 'opus',
    defaultRuntime: overrides.runtime ?? 'claude',
    escalationConfig: JSON.stringify({
      askHuman: true,
      askAi: { enabled: true, model: 'sonnet', maxCalls: 5 },
      advisor: { enabled: false },
      autoPauseAfter: 3,
      humanResponseTimeout: 3600,
    }),
  });
}

// ---------------------------------------------------------------------------
// Mock factories
// ---------------------------------------------------------------------------

export function createMockRuntime(overrides?: {
  spawn?: Runtime['spawn'];
  resume?: Runtime['resume'];
}): Runtime {
  return {
    type: 'claude',
    spawn: overrides?.spawn ?? vi.fn(async function* () {} as () => AsyncIterable<AgentEvent>),
    resume: overrides?.resume ?? vi.fn(async function* () {} as () => AsyncIterable<AgentEvent>),
    abort: vi.fn(async () => {}),
    suspend: vi.fn(async () => {}),
  };
}

export function createMockContainerManager(): ContainerManager {
  return {
    spawn: vi.fn(async () => 'container-123'),
    kill: vi.fn(async () => {}),
    stop: vi.fn(async () => {}),
    start: vi.fn(async () => {}),
    refreshFirewall: vi.fn(async () => {}),
    writeFile: vi.fn(async () => {}),
    readFile: vi.fn(async () => ''),
    readFileBinary: vi.fn(async () => Buffer.alloc(0)),
    extractDirectoryFromContainer: vi.fn(async () => {}),
    getStatus: vi.fn(async () => 'running' as const),
    execInContainer: vi.fn(async (_containerId, command) => {
      if (command[2]?.includes('autopod-validation-source-v1')) {
        const git = command.indexOf('/usr/bin/git');
        const args = command.slice(git + 3);
        const stdout = args.includes('symbolic-ref')
          ? `refs/heads/${command[3]?.slice('AUTOPOD_EXPECTED_BRANCH='.length)}\n`
          : args.includes('rev-parse')
            ? `${(args.includes('HEAD^{tree}') ? 'b' : 'a').repeat(40)}\n`
            : '';
        const trailer = command.includes('/bin/bash') ? command[git - 1] : '';
        return { stdout: stdout + trailer, stderr: '', exitCode: 0 };
      }
      if (command[2]?.includes('autopod-command-preflight-v1')) {
        const names = JSON.parse(command[3] ?? '[]') as string[];
        return {
          stdout: JSON.stringify(names.map((executable) => ({ executable, available: true }))),
          stderr: '',
          exitCode: 0,
        };
      }
      if (command.join(' ') === 'codex --version') {
        return { stdout: 'codex-cli 0.144.4\n', stderr: '', exitCode: 0 };
      }
      if (['claude --version', 'copilot --version', 'pi --version'].includes(command.join(' '))) {
        return { stdout: `${command[0]} 1.0.0\n`, stderr: '', exitCode: 0 };
      }
      return { stdout: '', stderr: '', exitCode: 0 };
    }),
    execStreaming: vi.fn(),
    attachTerminal: vi.fn(async () => ({
      onData: vi.fn(),
      onExit: vi.fn(),
      onError: vi.fn(),
      write: vi.fn(),
      resize: vi.fn(),
      close: vi.fn(),
    })),
  };
}

const mockRemoteStates = new WeakMap<object, (receipt: BranchPublicationReceipt) => void>();
/** Explicit historical unit-fixture premise; composed tests publish through the adapter. */
export function seedMockRemotePublication(
  manager: WorktreeManager,
  receipt: BranchPublicationReceipt,
): void {
  const record = manager.observeSourceBranch && mockRemoteStates.get(manager.observeSourceBranch);
  if (!record) throw new Error('Missing fake remote state');
  record(receipt);
}

export function createMockWorktreeManager(): WorktreeManager {
  // Model actual fake remote state, rather than granting a positive observation
  // for every branch before any publication has occurred.
  const remotes = new Map<string, string>();
  const key = (repository: string, branch: string) =>
    JSON.stringify([repository.replace(/\.git$/, ''), branch]);
  const recorded = (receipt: BranchPublicationReceipt) => {
    remotes.set(key(receipt.repository, receipt.branch), receipt.observedRemoteCommitSha);
    return receipt;
  };
  const observer = vi.fn(
    async (_root: string, repository: string, branch: string) =>
      remotes.get(key(repository, branch)) ?? null,
  );
  mockRemoteStates.set(observer, recorded);
  return {
    inspectSourceAdoption: vi.fn(mockSourceSnapshot),
    inspectSource: vi.fn(mockSourceSnapshot),
    inspectContractBase: vi.fn(async (_worktreePath, _baseBranch, facts) => ({
      baseCommitSha: 'a'.repeat(40),
      artifacts: facts.map((f) => ({
        path: f.artifact.path,
        exists: f.artifact.change !== 'create',
      })),
    })),
    create: vi.fn(async () => ({
      worktreePath: '/tmp/worktree/abc',
      bareRepoPath: '/tmp/bare/abc.git',
      startCommitSha: 'abc1234567890abcdef1234567890abcdef1234',
    })),
    cleanup: vi.fn(async () => {}),
    getDiffStats: vi.fn(async () => ({ filesChanged: 3, linesAdded: 50, linesRemoved: 10 })),
    classifyCanonicalDiff: vi.fn(
      async (_worktreePath, _baseCommit, expectedHead, expectedTree) => ({
        outcome: 'changed' as const,
        stats: { filesChanged: 3, linesAdded: 50, linesRemoved: 10 },
        hostHead: expectedHead,
        hostTree: expectedTree,
      }),
    ),
    hasChangesAgainstBase: vi.fn(async () => true),
    getChangedPathsAgainstBase: vi.fn(async () => ['file.ts']),
    getDiff: vi.fn(async () => 'diff --git a/file.ts b/file.ts\n+added line'),
    mergeBranch: vi.fn(async (config) => recorded(await mockCommittedPublication(config))),
    commitFiles: vi.fn(async () => {}),
    pushArtifactBranch: vi.fn(async () => true),
    commitPendingChanges: vi.fn(async () => false),
    commitPendingChangesWithGeneratedMessage: vi.fn(async () => false),
    pushBranch: vi.fn(async (...args: Parameters<WorktreeManager['pushBranch']>) =>
      recorded(await mockBranchPublication(...args)),
    ),
    observeSourceBranch: observer,
    ensureRemoteBranch: vi.fn(async ({ branch }) => ({ branch, created: false })),
    pullBranch: vi.fn(async () => ({ newCommits: false })),
    prepareApprovalRebase: vi.fn(async () => ({
      kind: 'unchanged' as const,
      baseCommitSha: 'b'.repeat(40),
    })),
    rebaseOntoBase: vi.fn(async () => ({ alreadyUpToDate: false, rebased: true, conflicts: [] })),
    getCommitLog: vi.fn(async () => 'abc1234 feat: implement feature\ndef5678 fix: edge case'),
    readBranchFolder: vi.fn(async ({ relPath }) => ({
      relPath,
      files: [],
      purposeMd: '',
      designMd: '',
    })),
    restoreFromHead: vi.fn(async () => ({
      restored: true,
      reason: 'Restored 0 deleted files from HEAD',
      restoredCount: 0,
    })),
  };
}

export function createMockRuntimeRegistry(runtime: Runtime): RuntimeRegistry {
  return {
    get: vi.fn(() => runtime),
  };
}

export function createPassingValidationResult(podId: string, attempt = 1): ValidationResult {
  return {
    podId,
    attempt,
    timestamp: new Date().toISOString(),
    smoke: {
      status: 'pass',
      build: { status: 'pass', output: '', duration: 100 },
      health: { status: 'pass', url: 'http://localhost:3000', responseCode: 200, duration: 50 },
      pages: [],
    },
    taskReview: null,
    overall: 'pass',
    duration: 5000,
  };
}

export function createFailingValidationResult(podId: string, attempt = 1): ValidationResult {
  return {
    podId,
    attempt,
    timestamp: new Date().toISOString(),
    smoke: {
      status: 'fail',
      build: { status: 'fail', output: 'Build error: type mismatch', duration: 200 },
      health: { status: 'fail', url: 'http://localhost:3000', responseCode: null, duration: 0 },
      pages: [],
    },
    taskReview: null,
    overall: 'fail',
    duration: 3000,
  };
}

export function createMockValidationEngine(
  resultFactory?: (config: { podId: string; attempt: number }) => ValidationResult,
): ValidationEngine {
  const defaultFactory = (config: { podId: string; attempt: number }) =>
    createPassingValidationResult(config.podId, config.attempt);

  return {
    validate: vi.fn(async (config) => (resultFactory ?? defaultFactory)(config)),
    runAdvisoryBrowserQa: vi.fn(async () => null),
  };
}

export function createMockRepoScanner(opts?: {
  decision?: 'pass' | 'warn' | 'block' | 'escalate';
  findings?: import('@autopod/shared').ScanFinding[];
  warningSection?: import('@autopod/shared').InjectedClaudeMdSection | null;
}): import('../security/index.js').RepoScanner {
  const decision = opts?.decision ?? 'pass';
  const findings = opts?.findings ?? [];
  const warningSection =
    opts?.warningSection !== undefined
      ? opts.warningSection
      : decision === 'pass'
        ? null
        : { heading: 'Security Notice', priority: 5, content: '- mock finding' };

  return {
    scan: vi.fn(async (checkpoint, ctx) => ({
      podId: ctx.podId,
      checkpoint,
      startedAt: Date.now(),
      completedAt: Date.now(),
      filesScanned: 0,
      filesSkipped: 0,
      scanIncomplete: false,
      incompleteReasons: [],
      findings,
      decision,
      warningSection,
    })),
  };
}

export function createMockProfileStore(db: Database.Database): ProfileStore {
  return {
    create: vi.fn(),
    get: vi.fn((name: string) => {
      const row = db.prepare('SELECT * FROM profiles WHERE name = ?').get(name) as
        | Record<string, unknown>
        | undefined;
      if (!row) throw new Error(`Profile "${name}" not found`);
      return {
        name: row.name as string,
        repoUrl: row.repo_url as string,
        defaultBranch: row.default_branch as string,
        template: row.template as StackTemplate,
        buildCommand: (row.build_command as string | null) ?? null,
        startCommand: (row.start_command as string | null) ?? null,
        healthPath: row.health_path as string,
        healthTimeout: row.health_timeout as number,
        smokePages: JSON.parse(row.validation_pages as string),
        maxValidationAttempts: row.max_validation_attempts as number,
        defaultModel: row.default_model as string,
        defaultRuntime: row.default_runtime as RuntimeType,
        customInstructions: (row.custom_instructions as string) ?? null,
        escalation: JSON.parse(row.escalation_config as string),
        executionTarget: 'local' as const,
        extends: null,
        warmImageTag: null,
        warmImageBuiltAt: null,
        mcpServers: JSON.parse((row.mcp_servers as string) ?? '[]'),
        claudeMdSections: JSON.parse((row.claude_md_sections as string) ?? '[]'),
        skills: JSON.parse((row.skills as string) ?? '[]'),
        networkPolicy: row.network_policy ? JSON.parse(row.network_policy as string) : null,
        actionPolicy: row.action_policy ? JSON.parse(row.action_policy as string) : null,
        outputMode: (row.output_mode as 'pr' | 'artifact' | 'workspace') ?? 'pr',
        modelProvider: (row.model_provider as Profile['modelProvider']) ?? 'anthropic',
        providerCredentials: row.provider_credentials
          ? JSON.parse(row.provider_credentials as string)
          : null,
        testCommand: (row.test_command as string) ?? null,
        prProvider: (row.pr_provider as 'github' | 'ado') ?? 'github',
        githubPat: (row.github_pat as string) ?? null,
        privateRegistries: JSON.parse((row.private_registries as string) ?? '[]'),
        registryPat: (row.registry_pat as string) ?? null,
        branchPrefix: (row.branch_prefix as string) ?? 'autopod/',
        containerMemoryGb: (row.container_memory_gb as number | null) ?? null,
        buildTimeout: (row.build_timeout as number | null) ?? 300,
        testTimeout: (row.test_timeout as number | null) ?? 600,
        version: (row.version as number | null) ?? 1,
        workerProfile: (row.worker_profile as string) ?? null,
        tokenBudget: (row.token_budget as number | null) ?? null,
        tokenBudgetWarnAt: (row.token_budget_warn_at as number | null) ?? 0.8,
        tokenBudgetPolicy: (row.token_budget_policy as 'soft' | 'hard' | null) ?? 'soft',
        maxBudgetExtensions: (row.max_budget_extensions as number | null) ?? null,
        pod: null,
        hasWebUi: row.has_web_ui !== undefined ? Boolean(row.has_web_ui) : true,
        issueWatcherEnabled: !!(row.issue_watcher_enabled as number),
        issueWatcherLabelPrefix: (row.issue_watcher_label_prefix as string) ?? 'autopod',
        pimActivations: row.pim_activations ? JSON.parse(row.pim_activations as string) : null,
        mergeStrategy: row.merge_strategy ? JSON.parse(row.merge_strategy as string) : {},
        sidecars: row.sidecars ? JSON.parse(row.sidecars as string) : null,
        trustedSource:
          row.trusted_source === null || row.trusted_source === undefined
            ? null
            : Boolean(row.trusted_source),
        securityScan: row.security_scan ? JSON.parse(row.security_scan as string) : null,
        createdAt: row.created_at as string,
        updatedAt: row.updated_at as string,
      };
    }),
    getRaw: vi.fn(),
    list: vi.fn(() => []),
    update: vi.fn(),
    setWarmImage: vi.fn(),
    delete: vi.fn(),
    exists: vi.fn(() => true),
    resolveCredentialOwner: vi.fn((name: string) => name),
  };
}

export function insertTestScheduledJob(
  db: Database.Database,
  overrides: Partial<ScheduledJob> = {},
): ScheduledJob {
  const repo = createScheduledJobRepository(db);
  const templateRepo = createScheduledJobTemplateRepository(db);
  const futureDate = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
  const id = overrides.id ?? `job-${Date.now()}`;
  const templateId = overrides.templateId ?? `tmpl-${id}`;
  const templateName = overrides.templateName ?? overrides.name ?? `Test Job ${id}`;
  const prompt = overrides.task ?? 'Run the test task';

  if (!db.prepare('SELECT 1 FROM scheduled_job_templates WHERE id = ?').get(templateId)) {
    templateRepo.insert({
      id: templateId,
      name: templateName,
      prompt,
    });
  }

  return repo.insert({
    id,
    name: templateName,
    templateId,
    profileName: overrides.profileName ?? 'test-profile',
    task: prompt,
    cronExpression: overrides.cronExpression ?? '0 9 * * 1',
    enabled: overrides.enabled ?? true,
    nextRunAt: overrides.nextRunAt ?? futureDate,
    lastRunAt: overrides.lastRunAt ?? null,
    lastPodId: overrides.lastPodId ?? null,
    catchupPending: overrides.catchupPending ?? false,
    fieldValues: overrides.fieldValues ?? {},
  });
}

// ---------------------------------------------------------------------------
// Agent event helpers
// ---------------------------------------------------------------------------

export function statusEvent(message: string): AgentEvent {
  return { type: 'status', timestamp: new Date().toISOString(), message };
}

export function completeEvent(result = 'Done'): AgentEvent {
  return { type: 'complete', timestamp: new Date().toISOString(), result };
}

export function completeWithTokensEvent(
  inputTokens: number,
  outputTokens: number,
  result = 'Done',
): AgentEvent {
  return {
    type: 'complete',
    timestamp: new Date().toISOString(),
    result,
    totalInputTokens: inputTokens,
    totalOutputTokens: outputTokens,
  };
}

export function escalationEvent(
  podId: string,
  question = 'What should I do?',
): AgentEscalationEvent {
  return {
    type: 'escalation',
    timestamp: new Date().toISOString(),
    escalationType: 'ask_human',
    payload: {
      id: `esc-${Date.now()}`,
      podId,
      type: 'ask_human',
      timestamp: new Date().toISOString(),
      payload: { question },
      response: null,
    },
  };
}

// ---------------------------------------------------------------------------
// Full test context
// ---------------------------------------------------------------------------

export interface TestContext {
  db: Database.Database;
  podRepo: PodRepository;
  escalationRepo: EscalationRepository;
  nudgeRepo: NudgeRepository;
  fixFeedbackRepo: FixFeedbackRepository;
  eventBus: EventBus;
  profileStore: ProfileStore;
  containerManager: ContainerManager;
  worktreeManager: WorktreeManager;
  runtimeRegistry: RuntimeRegistry;
  validationEngine: ValidationEngine;
  runtime: Runtime;
  enqueuedSessions: string[];
  deps: PodManagerDependencies;
}

export function createTestContext(opts?: {
  db?: Database.Database;
  validationResultFactory?: (config: { podId: string; attempt: number }) => ValidationResult;
  runtime?: Runtime;
  maxValidationAttempts?: number;
  /** Explicit fake-infrastructure premise: each mocked rework produces changed source. */
  simulatedReworkChangesSource?: boolean;
}): TestContext {
  const db = opts?.db ?? createTestDb();
  insertTestProfile(db, { maxValidationAttempts: opts?.maxValidationAttempts });

  const podRepo = createPodRepository(db);
  const eventRepo = createEventRepository(db);
  const escalationRepo = createEscalationRepository(db);
  const nudgeRepo = createNudgeRepository(db);
  const fixFeedbackRepo = createFixFeedbackRepository(db);
  const eventBus = createEventBus(eventRepo, logger);
  const profileStore = createMockProfileStore(db);

  const runtime = opts?.runtime ?? createMockRuntime();
  const containerManager = createMockContainerManager();
  const worktreeManager = createMockWorktreeManager();
  const runtimeRegistry = createMockRuntimeRegistry(runtime);
  const validationEngine = createMockValidationEngine(opts?.validationResultFactory);

  const enqueuedSessions: string[] = [];

  const deps: PodManagerDependencies = {
    ...(opts?.simulatedReworkChangesSource
      ? {
          captureRetryIdentity: async () => ({
            source: createHash('sha256')
              .update(String(vi.mocked(runtime.resume).mock.calls.length))
              .digest('hex'),
            contract: null,
            commands: null,
            environment: null,
            implementation: null,
          }),
        }
      : {}),
    podRepo,
    escalationRepo,
    nudgeRepo,
    fixFeedbackRepo,
    profileStore,
    eventBus,
    containerManagerFactory: { get: vi.fn(() => containerManager) },
    worktreeManager,
    runtimeRegistry,
    validationEngine,
    enqueueSession: (id) => enqueuedSessions.push(id),
    mcpBaseUrl: 'http://localhost:8080',
    daemonConfig: { mcpServers: [], claudeMdSections: [], skills: [] },
    getSecret: () => undefined,
    logger,
  };

  return {
    db,
    podRepo,
    escalationRepo,
    nudgeRepo,
    fixFeedbackRepo,
    eventBus,
    profileStore,
    containerManager,
    worktreeManager,
    runtimeRegistry,
    validationEngine,
    runtime,
    enqueuedSessions,
    deps,
  };
}

/** A process handle with explicit test-controlled exit; never spawns a provider. */
export function createMockChildProcess() {
  const child = new ChildProcess();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  const kill = vi.fn((_signal?: NodeJS.Signals | number) => true);
  child.kill = kill;
  return { child, kill };
}
