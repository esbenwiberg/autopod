import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import type { Dirent } from 'node:fs';
import { access, mkdir, readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify, stripVTControlCharacters } from 'node:util';
import type {
  AdvisoryBrowserQaResult,
  DeviationsAssessment,
  FactArtifactChange,
  FactCheckResult,
  FactValidationResult,
  HealthResult,
  PageResult,
  ReviewProgressAxis,
  ReviewProgressSnapshot,
  TaskReviewResult,
  ValidationInfrastructureFailure,
  ValidationOperationDiagnostic,
  ValidationOverride,
  ValidationResult,
} from '@autopod/shared';
import {
  AutopodError,
  computeCostWithCache,
  getPresetConfig,
  sanitize,
  sanitizeDeep,
} from '@autopod/shared';
import { generateValidationScript, parsePageResults } from '@autopod/validator';
import type { Logger } from 'pino';
import {
  ExecInterruptedError,
  ExecNotDispatchedError,
  isObservedExitCode,
} from '../containers/exec-exit-evidence.js';
import type {
  ContainerManager,
  SandboxFactsArtifactObserver,
  SandboxFactsArtifactProof,
} from '../interfaces/container-manager.js';
import { REVIEW_ADMISSION_BLOCKED, REVIEW_RETRY_BLOCKED } from '../interfaces/reviewer-executor.js';
import type {
  ValidationEngine,
  ValidationEngineConfig,
  ValidationPhaseCallbacks,
} from '../interfaces/validation-engine.js';
import { buildSupervisorCommand } from '../pods/preview-supervisor.js';
import { wrapValidationExecCommand } from '../pods/registry-injector.js';
import { createProviderAnthropicClient } from '../providers/llm-client.js';
import { ClaudeCliError, runClaudeCli } from '../runtimes/run-claude-cli.js';
import { boundOutput } from '../util/bounded-output.js';
import { resolveSandboxCheckpointSourceHead } from '../worktrees/sandbox-workspace-checkpoint.js';
import { runAdvisoryBrowserQa } from './advisory-browser-qa-runner.js';
import { createArtifactExecutionBoundary } from './artifact-execution-boundary.js';
import {
  ContainerReviewerUnavailableError,
  runContainerReviewer,
} from './container-reviewer-runner.js';
import { normalizeContractPath } from './contract-path.js';
import type { HostBrowserRunner } from './host-browser-runner.js';
import {
  incompleteDependencyAudit,
  npmAuditOutputLimit,
  parseNpmDependencyAudit,
} from './npm-dependency-audit.js';
import { safeValidationCause } from './operation-diagnostic.js';
import { getPreSubmitCacheDecision, hashDiff } from './pre-submit-review.js';
import { runAgenticReview } from './review-agentic-runner.js';
import { createFrozenReviewPacket, REVIEW_AXES, runReviewBatch } from './review-batch-runner.js';
import { CodexReviewError, runCodexReview } from './review-codex-runner.js';
import { gatherReviewContext, type ReviewContext } from './review-context-builder.js';
import { applyDiffFilterToParsed } from './review-finding-filter.js';
import {
  activeLedgerEntries,
  activeLedgerFindings,
  boundedClosureRepairDelta,
  closurePrompt,
  closureVerificationChunks,
  parseClosureVerification,
  reconcileReviewLedger,
} from './review-ledger.js';
import { REVIEW_STAGE_INSTRUCTIONS } from './review-stage-instructions.js';
import {
  reviewClosureOutputContract,
  taskReviewOutputContract,
} from './review-structured-output.js';
import { runToolUseReview, ToolReviewError } from './review-tool-runner.js';
import { ReviewerApiDeadlineError, reviewerApiBudget } from './reviewer-api-budget.js';
import { councilBudgetRefusal, ReviewerBudgetAdmissionError } from './reviewer-budget-admission.js';
import {
  hasTruncatedReviewDiff,
  MAX_ISOLATED_REVIEW_INPUT_BYTES,
} from './reviewer-input-bounds.js';
import { runValidationCommand } from './run-validation-command.js';
import { runWithValidationEvidence } from './run-with-evidence.js';
import { prepareTestMemory, requireMemoryImprovement } from './test-process-memory.js';
import type { ValidationEvidenceCache } from './validation-evidence-cache.js';

const execFileAsync = promisify(execFile);

async function readReviewHead(
  worktreePath: string | undefined,
  fallback: string | undefined,
): Promise<string> {
  if (!worktreePath) return fallback ?? 'unavailable';
  try {
    const { stdout } = await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: worktreePath });
    return stdout.trim();
  } catch {
    return fallback ?? 'unavailable';
  }
}

async function readRepairDelta(
  worktreePath: string | undefined,
  podId: string,
  fromHead: string,
  toHead: string,
): Promise<{
  status: 'available' | 'unavailable';
  fromHead: string;
  toHead: string;
  diff?: string;
  diffHash?: string;
  reason?: string;
}> {
  if (!worktreePath || fromHead === 'unavailable' || toHead === 'unavailable')
    return { status: 'unavailable', fromHead, toHead, reason: 'reviewed heads unavailable' };
  try {
    const directlyRelated = await execFileAsync(
      'git',
      ['merge-base', '--is-ancestor', fromHead, toHead],
      { cwd: worktreePath },
    ).then(
      () => true,
      () => false,
    );
    if (!directlyRelated) {
      const [fromCheckpointSource, toCheckpointSource] = await Promise.all([
        resolveSandboxCheckpointSourceHead(worktreePath, podId, fromHead),
        resolveSandboxCheckpointSourceHead(worktreePath, podId, toHead),
      ]);
      if (!fromCheckpointSource && !toCheckpointSource) {
        throw new Error('reviewed heads are unrelated and not verified sandbox checkpoints');
      }
      await execFileAsync(
        'git',
        [
          'merge-base',
          '--is-ancestor',
          fromCheckpointSource ?? fromHead,
          toCheckpointSource ?? toHead,
        ],
        { cwd: worktreePath },
      );
    }
    const { stdout } = await execFileAsync(
      'git',
      ['diff', '--no-ext-diff', '--no-textconv', `${fromHead}..${toHead}`],
      { cwd: worktreePath, maxBuffer: 1_100_000 },
    );
    const diff = boundedReviewPacketString(stdout, 1_000_000);
    return {
      status: 'available',
      fromHead,
      toHead,
      diff,
      diffHash: createHash('sha256').update(diff).digest('hex'),
    };
  } catch (error) {
    return {
      status: 'unavailable',
      fromHead,
      toHead,
      reason: error instanceof Error ? error.message.slice(0, 500) : 'repair delta unavailable',
    };
  }
}

function boundedReviewPacketText(value: unknown, limit = 40_000): string {
  const config = getPresetConfig('strict');
  return boundedReviewPacketString(JSON.stringify(sanitizeDeep(value, config)) ?? 'null', limit);
}

function boundedReviewPacketString(value: string, limit: number): string {
  return truncateUtf8(sanitize(value, getPresetConfig('strict')), limit);
}

function truncateUtf8(value: string, limit: number): string {
  if (Buffer.byteLength(value, 'utf8') <= limit) return value;
  let lower = 0;
  let upper = value.length;
  while (lower < upper) {
    const midpoint = Math.ceil((lower + upper) / 2);
    if (Buffer.byteLength(value.slice(0, midpoint), 'utf8') <= limit) lower = midpoint;
    else upper = midpoint - 1;
  }
  // Do not return a dangling UTF-16 surrogate if the byte boundary bisected a
  // code point. This only operates on a field, never a serialized record or ID.
  const end = lower > 0 && /[\uD800-\uDBFF]/.test(value[lower - 1] ?? '') ? lower - 1 : lower;
  return value.slice(0, end);
}

const MAX_INITIAL_REVIEW_FINDINGS = 100;
const MAX_INITIAL_REVIEW_BYTES = 200_000;
const MAX_INITIAL_SEMANTIC_BYTES = 32_000;
const MAX_PERSISTED_FIRST_GATE_FINDINGS = 4_096;
// Bound work on adversarial arrays separately from the supported unique-finding
// capacity. Entries beyond this scan window are never treated as reviewed: the
// packet receives the same durable, blocking overflow provenance.
const MAX_FIRST_GATE_INPUT_ENTRIES = MAX_PERSISTED_FIRST_GATE_FINDINGS * 2;
// Retain at most this many durable first-gate entries. Any excess becomes one
// deterministic blocking overflow marker rather than unbounded model output.
const MAX_TASK_REVIEW_ISSUES = 4_096;
const FIRST_GATE_OVERFLOW_PREFIX = '[REVIEW OVERFLOW]';

function isFirstGateOverflowIssue(issue: string): boolean {
  return issue.startsWith(FIRST_GATE_OVERFLOW_PREFIX);
}

function initialBroadFindingId(issue: string): string {
  // This deliberately has a fixed per-issue bound, independent of packet space
  // consumed by preceding findings. Never derive semantic identity from text
  // after aggregate packet truncation. Keep the established normalization so
  // existing initial-review override and ledger identities continue to match.
  // Identity is a one-way digest and never persists model text, so it can use
  // the complete original issue without routing large or sensitive content
  // through the expensive text sanitizer. The separately persisted display
  // field is always structurally sanitized and byte-bounded below.
  const normalized = issue
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return `initial-${createHash('sha256').update(normalized).digest('hex').slice(0, 16)}`;
}

function persistedFirstGateFindings(
  findings:
    | Array<{ id: string; source: 'initial-review'; issue: string; filterIssue?: string }>
    | undefined,
): TaskReviewResult['firstGateFindings'] {
  return findings?.map(({ id, source, issue }) => ({ id, source, issue }));
}

export function initialBroadFindings(review: TaskReviewResult) {
  const findings = [];
  const seen = new Set<string>();
  let bytes = 0;
  const sources =
    review.firstGateFindings ??
    review.issues.map((issue) => ({ id: initialBroadFindingId(issue), issue }));
  for (const source of sources) {
    const { issue } = source;
    if (findings.length >= MAX_INITIAL_REVIEW_FINDINGS || bytes >= MAX_INITIAL_REVIEW_BYTES) break;
    const sanitizedIssue = boundedReviewPacketString(issue, 8_000);
    const id = source.id;
    if (seen.has(id)) continue;
    const remaining = MAX_INITIAL_REVIEW_BYTES - bytes;
    const boundedIssue = truncateUtf8(sanitizedIssue, remaining);
    if (!boundedIssue) break;
    seen.add(id);
    findings.push({
      // Identity is semantic: attempts and issue order must not change it.
      id,
      source: 'initial-review' as const,
      issue: boundedIssue,
    });
    bytes += Buffer.byteLength(boundedIssue, 'utf8');
  }
  return findings;
}

/**
 * The frozen packet is deliberately small, but first-gate blockers may not be
 * dropped from durable history merely because they did not fit in that packet.
 */
function initialBroadLedgerFindings(review: TaskReviewResult) {
  const findings = [];
  const seen = new Set<string>();
  const sources =
    review.firstGateFindings ??
    review.issues.map((issue) => ({ id: initialBroadFindingId(issue), issue }));
  for (const source of sources) {
    const { issue } = source;
    if (review.firstGateOverflow && isFirstGateOverflowIssue(issue)) continue;
    if (findings.length >= MAX_PERSISTED_FIRST_GATE_FINDINGS) break;
    const id = source.id;
    if (seen.has(id)) continue;
    seen.add(id);
    findings.push({
      id,
      source: 'initial-review' as const,
      issue: boundedReviewPacketString(issue, 8_000),
    });
  }
  return findings;
}

interface PackageJsonManifest {
  scripts?: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

interface InfrastructureAwareResult {
  infrastructureFailure?: ValidationInfrastructureFailure;
}

interface TestRunResult extends InfrastructureAwareResult {
  memoryEvidence?: import('@autopod/shared').TestProcessMemoryEvidence;
  status: 'pass' | 'fail' | 'skip';
  duration: number;
  stdout?: string;
  stderr?: string;
}

/**
 * Reset the worktree to HEAD on both filesystems validation evaluates against:
 * the container's `/workspace` (build/lint/sast/test/health/pages all run
 * there via `execInContainer`) and the daemon-host worktree at `worktreePath`
 * (Tier-2/3 reviewers run there with `Read`/`read_file` access).
 *
 * Without this, untracked files leak into validation in two distinct ways:
 *   1. Native build tools (`dotnet build`, etc.) discover source files via
 *      filesystem walk, not the git index, so untracked `.cs`/`.ts` files
 *      get compiled and surface as build failures unrelated to the PR.
 *   2. The agentic reviewer can `Read` any path under `worktreePath`, so even
 *      with prompt-level "DO NOT FLAG" carve-outs it routinely cites untracked
 *      files as scope creep when triggered by other signals (e.g. build
 *      output naming the file).
 *
 * `git clean -fd` (NOT `-fdx`) preserves gitignored caches like `node_modules`,
 * `bin/`, `obj/`, `dist/`, `.next/` so subsequent build phases keep their
 * incremental state. Combined with `git reset --hard HEAD` it restores the
 * worktree to "exactly what's committed" — which is the only thing validation
 * should be evaluating.
 *
 * Ordinary cleanup is best-effort. Sandbox validation first adopts this pod's
 * verified host checkpoint so captured uncommitted work becomes its candidate.
 * Failure to adopt that checkpoint blocks validation and preserves the workspace.
 */
async function resetWorktreeToHead(
  containerManager: ContainerManager,
  config: ValidationEngineConfig,
  log?: Logger,
): Promise<void> {
  const cmd = 'git reset --hard HEAD && git clean -fd';
  let containerCmd = cmd;
  if (config.executionTarget === 'sandbox' && config.worktreePath) {
    // The live worker HEAD intentionally excludes daemon snapshot commits.
    // Adopt only this pod's host-verified checkpoint before removing untracked
    // files, otherwise cleanup erases deliverable work and the next checkpoint
    // incorrectly supersedes the preserved candidate with its empty baseline.
    const checkpoint = (
      await execFileAsync('git', ['rev-parse', 'HEAD'], {
        cwd: config.worktreePath,
      })
    ).stdout.trim();
    const sourceHead = await resolveSandboxCheckpointSourceHead(
      config.worktreePath,
      config.podId,
      checkpoint,
    );
    if (!sourceHead || !/^[a-f0-9]{40}$/.test(checkpoint)) {
      throw new AutopodError(
        'Verified sandbox validation checkpoint unavailable',
        'SANDBOX_VALIDATION_CHECKPOINT_UNAVAILABLE',
        503,
      );
    }
    containerCmd = `git reset --hard ${checkpoint} && git clean -fd`;
  }

  // Container side — feeds Lint/SAST/Build/Tests/Health/Pages/Facts.
  // Always run at /workspace (repo root) regardless of buildWorkDir, so
  // untracked files anywhere in the worktree are removed, not just the
  // build subdir.
  try {
    const result = await containerManager.execInContainer(
      config.containerId,
      ['sh', '-c', containerCmd],
      {
        cwd: '/workspace',
        timeout: 30_000,
      },
    );
    if (result.exitCode !== 0) {
      if (containerCmd !== cmd) {
        throw new AutopodError(
          'Sandbox could not adopt its verified validation checkpoint',
          'SANDBOX_VALIDATION_CHECKPOINT_UNAVAILABLE',
          503,
        );
      }
      log?.warn(
        { exitCode: result.exitCode, stderr: result.stderr.slice(0, 500) },
        'pre-validation worktree reset returned non-zero in container — continuing',
      );
    }
  } catch (err) {
    if (
      containerCmd !== cmd ||
      (config.executionTarget === 'sandbox' &&
        (err instanceof ExecNotDispatchedError ||
          (err instanceof AutopodError && err.code === 'EXEC_EXIT_UNVERIFIED')))
    )
      throw err;
    log?.warn({ err }, 'pre-validation worktree reset failed in container — continuing');
  }

  // Host side — feeds Tier-2/3 review (worktreePath is optional; only set
  // for review-eligible runs). Skip silently otherwise.
  if (config.worktreePath) {
    try {
      await execFileAsync('sh', ['-c', cmd], { cwd: config.worktreePath, timeout: 30_000 });
    } catch (err) {
      log?.warn({ err }, 'pre-validation worktree reset failed on host — continuing');
    }
  }
}

/**
 * Local validation engine with build, health check, and AI task review.
 *
 * Page validation is intentionally skipped — it requires a browser (Playwright),
 * which is not available in this sandbox environment.
 */
export class ValidationInterruptedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ValidationInterruptedError';
  }
}

export function createLocalValidationEngine(
  baseContainerManager: ContainerManager,
  logger?: Logger,
  hostBrowserRunner?: HostBrowserRunner,
  screenshotStore?: import('../pods/screenshot-store.js').ScreenshotStore,
  evidenceCache?: ValidationEvidenceCache,
  internalCapabilities?: { azureFactsObservedProof?: (containerId: string) => boolean },
): ValidationEngine {
  const log = logger?.child({ component: 'local-validation-engine' });

  return {
    async validate(
      config: ValidationEngineConfig,
      onProgress?: (message: string) => void,
      signal?: AbortSignal,
      callbacks?: ValidationPhaseCallbacks,
    ): Promise<ValidationResult> {
      const boundary =
        config.artifactSource || config.executionTarget === 'sandbox'
          ? createArtifactExecutionBoundary(
              baseContainerManager,
              config.artifactSource?.assertCurrent,
              config.executionTarget === 'sandbox',
            )
          : undefined;
      const containerManager = boundary?.manager ?? baseContainerManager;
      const startTime = Date.now();

      // Secondary abort controller fired when the stability monitor detects a crash.
      const crashController = new AbortController();

      function checkAbort(): void {
        config.artifactSource?.assertCurrent?.();
        if (signal?.aborted) throw new ValidationInterruptedError('Validation interrupted by user');
        if (crashController.signal.aborted)
          throw new ValidationInterruptedError(
            'App crashed after passing health check — unreachable during validation',
          );
      }

      let stopMonitor: (() => void) | undefined;
      let infrastructureFailure: ValidationInfrastructureFailure | undefined;
      const completed: Partial<ValidationResult> = {};

      try {
        const skipPhases = config.skipPhases ?? [];

        // ── Phase 0: Reset worktree to HEAD ─────────────────────────────
        // Untracked / uncommitted files must not influence validation.
        // See `resetWorktreeToHead` for the full failure-mode rationale.
        checkAbort();
        try {
          if (config.artifactSource) await config.artifactSource.verify();
          else if (config.verifyFreshSavedSource) await config.verifyFreshSavedSource();
          else if (!config.reviewOnly) await resetWorktreeToHead(containerManager, config, log);
        } catch (err) {
          const resetInfrastructureFailure = classifyValidationInfrastructureFailure(
            'setup',
            err,
            config.executionTarget,
          );
          if (!resetInfrastructureFailure) throw err;
          const setupResult = {
            status: 'skip' as const,
            output: validationInfrastructureOutput(err),
            duration: Date.now() - startTime,
          };
          return makeSetupFailedResult(config, startTime, setupResult, resetInfrastructureFailure);
        }

        // ── Phase 0.5: Setup ───────────────────────────────────────────
        // Optional pre-validation setup command (e.g. seed a DB, start a
        // service) that must pass before any blocking phases run.
        checkAbort();
        let setupResult: import('@autopod/shared').SetupResult;
        if (skipPhases.includes('setup')) {
          setupResult = {
            status: 'skip',
            output: 'Setup phase skipped by profile configuration',
            duration: 0,
          };
          callbacks?.onPhaseCompleted?.('setup', 'skip', setupResult);
        } else if (!config.validationSetupCommand) {
          setupResult = { status: 'skip', output: '', duration: 0 };
          callbacks?.onPhaseCompleted?.('setup', 'skip', setupResult);
        } else {
          callbacks?.onPhaseStarted?.('setup');
          const setupStart = Date.now();
          let setupExecResult: { stdout: string; stderr: string; exitCode: number };
          try {
            setupExecResult = await runValidationCommand(
              containerManager,
              config.executionTarget,
              config.containerId,
              wrapValidationExecCommand(
                config.validationSetupCommand,
                config.extraExecEnv,
                config.nonSecretExecEnv,
              ),
              {
                cwd: '/workspace',
                timeout: config.buildTimeout ?? 300_000,
                ...(config.extraExecEnv ? { env: config.extraExecEnv } : {}),
              },
            );
          } catch (err) {
            const duration = Date.now() - setupStart;
            const setupInfrastructureFailure = classifyValidationInfrastructureFailure(
              'setup',
              err,
              config.executionTarget,
            );
            if (setupInfrastructureFailure) {
              setupResult = {
                status: 'skip',
                output: validationInfrastructureOutput(
                  err,
                  (err as { partialOutput?: string })?.partialOutput ?? '',
                ),
                duration,
              };
              callbacks?.onPhaseCompleted?.('setup', 'skip', setupResult);
              return makeSetupFailedResult(
                config,
                startTime,
                setupResult,
                setupInfrastructureFailure,
              );
            }
            const message = err instanceof Error ? err.message : String(err);
            setupResult = {
              status: 'fail',
              output: interruptedOutput(
                message,
                (err as { partialOutput?: string })?.partialOutput ?? '',
              ),
              duration,
            };
            callbacks?.onPhaseCompleted?.('setup', 'fail', setupResult);
            return makeSetupFailedResult(config, startTime, setupResult);
          }
          const setupDuration = Date.now() - setupStart;
          const setupInfrastructureFailure = classifyCommandResourceFailure(
            'setup',
            setupExecResult,
            config.executionTarget,
          );
          if (setupInfrastructureFailure) {
            const rawOutput = [setupExecResult.stdout, setupExecResult.stderr]
              .filter(Boolean)
              .join('\n');
            setupResult = {
              status: 'skip',
              output: boundOutput(
                `${setupInfrastructureFailure.message}\n\n--- setup output ---\n${rawOutput}`,
              ),
              duration: setupDuration,
            };
            callbacks?.onPhaseCompleted?.('setup', 'skip', setupResult);
            return makeSetupFailedResult(
              config,
              startTime,
              setupResult,
              setupInfrastructureFailure,
            );
          }
          if (setupExecResult.exitCode !== 0) {
            setupResult = {
              status: 'fail',
              output: boundOutput(
                [setupExecResult.stdout, setupExecResult.stderr].filter(Boolean).join('\n'),
              ),
              duration: setupDuration,
            };
            callbacks?.onPhaseCompleted?.('setup', 'fail', setupResult);
            return makeSetupFailedResult(config, startTime, setupResult);
          }
          setupResult = {
            status: 'pass',
            output: boundOutput(setupExecResult.stdout),
            duration: setupDuration,
          };
          callbacks?.onPhaseCompleted?.('setup', 'pass', setupResult);
        }

        // ── Phase 1: Lint ──────────────────────────────────────────────
        checkAbort();
        let lintResult: Awaited<ReturnType<typeof runLint>>;
        if (skipPhases.includes('lint')) {
          lintResult = { status: 'skip', output: '', duration: 0 };
        } else {
          callbacks?.onPhaseStarted?.('lint');
          if (config.lintCommand) onProgress?.('Running lint…');
          lintResult = await runWithValidationEvidence(
            config.podId,
            'lint',
            () => runLint(containerManager, config, log),
            evidenceCache,
            config.captureEvidenceIdentity,
          );
        }
        const { infrastructureFailure: _interruptedLintFailure, ...completedLint } = lintResult;
        completed.lint = completedLint;
        completed.setup = setupResult;
        infrastructureFailure = lintResult.infrastructureFailure;
        callbacks?.onPhaseCompleted?.('lint', lintResult.status, lintResult);

        // ── Phase 2: SAST ──────────────────────────────────────────────
        checkAbort();
        let sastResult: Awaited<ReturnType<typeof runSast>>;
        if (skipPhases.includes('sast') || infrastructureFailure) {
          sastResult = { status: 'skip', output: '', duration: 0 };
        } else {
          callbacks?.onPhaseStarted?.('sast');
          if (config.sastCommand) onProgress?.('Running SAST…');
          sastResult = await runSast(containerManager, config, log);
        }
        const { infrastructureFailure: _interruptedSastFailure, ...completedSast } = sastResult;
        completed.sast = completedSast;
        infrastructureFailure ??= sastResult.infrastructureFailure;
        callbacks?.onPhaseCompleted?.('sast', sastResult.status, sastResult);

        checkAbort();
        if (config.dependencyAudit && !config.reviewOnly) {
          callbacks?.onPhaseStarted?.('dependency-audit');
          const failOn = config.dependencyAudit.failOn ?? 'never';
          if (!infrastructureFailure) onProgress?.('Running dependency audit…');
          const audit = infrastructureFailure
            ? { result: incompleteDependencyAudit(failOn) }
            : await runDependencyAudit(containerManager, config, failOn);
          completed.dependencyAudit = audit.result;
          infrastructureFailure ??= audit.infrastructureFailure;
          checkAbort();
          callbacks?.onPhaseCompleted?.(
            'dependency-audit',
            audit.result.thresholdFailed || audit.infrastructureFailure ? 'fail' : 'pass',
            audit.result,
          );
        }

        // ── Phase 3: Build ─────────────────────────────────────────────
        checkAbort();
        const buildBlocked = !!infrastructureFailure;
        let buildResult: Awaited<ReturnType<typeof runBuild>>;
        if (skipPhases.includes('build') || infrastructureFailure) {
          buildResult = {
            status: 'pass',
            output: infrastructureFailure
              ? 'Build skipped — validation infrastructure failed earlier'
              : 'Build phase skipped by profile configuration',
            duration: 0,
          };
        } else {
          callbacks?.onPhaseStarted?.('build');
          if (config.buildCommand) onProgress?.('Running build…');
          buildResult = await runBuild(containerManager, config, log);
        }
        const { infrastructureFailure: _interruptedBuildFailure, ...completedBuild } = buildResult;
        completed.smoke = {
          status:
            infrastructureFailure || buildResult.infrastructureFailure
              ? 'fail'
              : buildResult.status,
          build:
            buildBlocked ||
            ['EXEC_EXIT_UNVERIFIED', 'EXEC_NOT_DISPATCHED'].includes(
              buildResult.infrastructureFailure?.code ?? '',
            )
              ? { ...completedBuild, status: 'skip' }
              : completedBuild,
          health: { status: 'skip', url: '', responseCode: null, duration: 0 },
          pages: [],
        };
        infrastructureFailure ??= buildResult.infrastructureFailure;
        callbacks?.onPhaseCompleted?.(
          'build',
          infrastructureFailure?.phase === 'build' ? 'skip' : buildResult.status,
          buildResult,
        );

        // ── Phase 4: Test ──────────────────────────────────────────────
        checkAbort();
        let testResult: TestRunResult;
        if (skipPhases.includes('test') || infrastructureFailure) {
          testResult = { status: 'skip', duration: 0 };
        } else {
          callbacks?.onPhaseStarted?.('test');
          if (buildResult.status === 'pass' && config.testCommand) onProgress?.('Running tests…');
          testResult =
            buildResult.status === 'pass'
              ? await runWithValidationEvidence(
                  config.podId,
                  'test',
                  () => runTests(containerManager, config, log),
                  evidenceCache,
                  config.captureEvidenceIdentity,
                )
              : { status: 'skip' as const, duration: 0 };
        }
        const { infrastructureFailure: _interruptedTestFailure, ...completedTest } = testResult;
        completed.test = completedTest;
        infrastructureFailure ??= testResult.infrastructureFailure;
        callbacks?.onPhaseCompleted?.('test', testResult.status, testResult);

        // ── Phase 5: Health check ──────────────────────────────────────
        // Skipped when the profile has no web UI — there's nothing to start,
        // no endpoint to poll, and downstream Pages validation is
        // inapplicable too.
        checkAbort();
        const skipForNoWebUi = config.hasWebUi === false;
        let healthResult: HealthResult;
        if (skipPhases.includes('health') || infrastructureFailure) {
          healthResult = { status: 'skip', url: '', responseCode: null, duration: 0 };
        } else {
          callbacks?.onPhaseStarted?.('health');
          if (!skipForNoWebUi && buildResult.status === 'pass' && config.startCommand)
            onProgress?.('Running health check…');
          healthResult = skipForNoWebUi
            ? {
                status: 'skip',
                url: '',
                responseCode: null,
                duration: 0,
              }
            : buildResult.status === 'pass'
              ? await runHealthCheck(containerManager, config, log)
              : {
                  status: 'fail',
                  url: getHealthCheckUrl(config),
                  responseCode: null,
                  duration: 0,
                };
        }
        if (completed.smoke) completed.smoke.health = healthResult;
        const infrastructureAwareHealth = healthResult as HealthResult & InfrastructureAwareResult;
        infrastructureFailure ??= infrastructureAwareHealth.infrastructureFailure;
        callbacks?.onPhaseCompleted?.('health', healthResult.status, healthResult);

        // After health passes, watch for post-startup crashes in the background.
        // If the app goes down during smoke/review-adjacent phases, abort validation with a
        // clear "app crashed" message rather than a cryptic ERR_CONNECTION_REFUSED.
        if (healthResult.status === 'pass' && config.startCommand) {
          const healthUrl = getHealthCheckUrl(config);
          stopMonitor = startAppStabilityMonitor(
            async () => {
              const probe = await probeHealthEndpoint(containerManager, config, 3_000);
              return isHealthyStatus(probe.responseCode);
            },
            () => {
              log?.warn(
                { podId: config.podId, url: healthUrl, probeMode: config.webProbeMode ?? 'host' },
                'App became unreachable after health check passed — aborting validation',
              );
              crashController.abort();
            },
          );
        }

        // ── Phase 6: Page validation ───────────────────────────────────
        checkAbort();
        let pages: PageResult[];
        let pagesStatus: 'pass' | 'fail' | 'skip';
        if (skipPhases.includes('pages') || infrastructureFailure) {
          pages = [];
          pagesStatus = 'skip';
        } else {
          callbacks?.onPhaseStarted?.('pages');
          if (healthResult.status === 'pass' && config.smokePages.length > 0)
            onProgress?.('Validating pages…');
          try {
            pages =
              healthResult.status === 'pass' && config.smokePages.length > 0
                ? await runPageValidation(containerManager, config, log, hostBrowserRunner)
                : [];
          } catch (err) {
            const pagesInfrastructureFailure = classifyValidationInfrastructureFailure(
              'pages',
              err,
            );
            if (!pagesInfrastructureFailure) throw err;
            infrastructureFailure = pagesInfrastructureFailure;
            pages = [];
          }
          // Health must actually pass for Pages to mean anything. When health is
          // 'fail' the app never came up, so `pages` is the empty array — and
          // `[].every(...)` is vacuously true, which previously surfaced a
          // bogus "All pages passed" while the failure was attributed to
          // Health. Treat any non-pass health as 'skip' to keep Pages honest;
          // the upstream Health failure already trips the tier-1 gate.
          pagesStatus =
            infrastructureFailure?.phase === 'pages'
              ? 'fail'
              : healthResult.status !== 'pass' || config.smokePages.length === 0
                ? 'skip'
                : pages.every((p) => p.status === 'pass')
                  ? 'pass'
                  : 'fail';
        }
        callbacks?.onPhaseCompleted?.('pages', pagesStatus, pages);

        // ── Tier-1 gate ────────────────────────────────────────────────
        // Cheap deterministic phases (lint/sast/build/test/health/pages) must
        // all pass-or-skip before we spend money on the AI tiers. If any
        // failed, facts + review are skipped — the agent gets the tier-1 findings
        // first and AI checks only run on code that's actually buildable.
        // 'skip' counts as pass (legit skips: no test command, no smoke pages,
        // no web UI, profile-level skipPhases).
        const tier1Pass =
          config.reviewOnly ||
          (!infrastructureFailure &&
            lintResult.status !== 'fail' &&
            sastResult.status !== 'fail' &&
            !completed.dependencyAudit?.thresholdFailed &&
            buildResult.status === 'pass' &&
            testResult.status !== 'fail' &&
            healthResult.status !== 'fail' &&
            pagesStatus !== 'fail');

        // ── Phase 7: Required Facts ────────────────────────────────────
        // Contract facts are the post-merge survival layer: concrete artifacts
        // and commands the validator can execute without model interpretation.
        checkAbort();
        let factValidation: FactValidationResult | null;
        let factsStatus: 'pass' | 'fail' | 'skip' | 'pending_human';
        if (skipPhases.includes('facts')) {
          factValidation = { status: 'skip', results: [] };
          factsStatus = 'skip';
        } else {
          callbacks?.onPhaseStarted?.('facts');
          if (tier1Pass && config.contract?.requiredFacts.length)
            onProgress?.('Checking required facts…');
          if (tier1Pass) {
            try {
              const assertOwner = config.assertReviewerCurrent;
              let probe: SandboxFactsArtifactObserver | undefined;
              const observeArtifact =
                config.executionTarget === 'sandbox' &&
                internalCapabilities?.azureFactsObservedProof?.(config.containerId)
                  ? async (artifactPath: string) => {
                      if (!assertOwner) throw factsArtifactObserverUnavailable('ownership guard');
                      const assertCurrent = () => {
                        boundary?.assertVerified();
                        checkAbort();
                        assertOwner();
                      };
                      // Resolve once, only for eligible artifacts. Explicit enrollment
                      // never falls back to the legacy buffered artifact commands.
                      assertCurrent();
                      probe ??= containerManager.getSandboxFactsArtifactObserver?.(
                        config.containerId,
                      );
                      if (!probe) throw factsArtifactObserverUnavailable('Sandbox route');
                      const proof = await probe(artifactPath, assertCurrent).catch(
                        (error: unknown) => {
                          const failure = classifyValidationInfrastructureFailure(
                            'facts',
                            error,
                            config.executionTarget,
                          );
                          // The combined presence/hash probe is not the fact command.
                          if (failure)
                            throw new ValidationCommandInfrastructureError({
                              ...failure,
                              factOperation: 'artifact-hash',
                            });
                          throw error;
                        },
                      );
                      assertCurrent();
                      return proof;
                    }
                  : undefined;
              factValidation = await runFactValidation(
                containerManager,
                config,
                log,
                hostBrowserRunner,
                observeArtifact,
              );
            } catch (err) {
              const factsInfrastructureFailure = classifyValidationInfrastructureFailure(
                'facts',
                err,
                config.executionTarget,
              );
              if (!factsInfrastructureFailure) throw err;
              infrastructureFailure = factsInfrastructureFailure;
              factValidation = { status: 'skip', results: [] };
            }
          } else {
            factValidation = { status: 'skip', results: [] };
          }
          factsStatus = factValidation.status;
        }
        callbacks?.onPhaseCompleted?.('facts', factsStatus, factValidation);

        // ── Phase 8: AI Task Review ────────────────────────────────────
        checkAbort();
        let taskReview: TaskReviewResult | null;
        let reviewTokenUsage: TaskReviewResult['tokenUsage'];
        let reviewSkipReason: string | undefined;
        let reviewSkipKind: ValidationResult['reviewSkipKind'];
        let reviewOperationDiagnostic: ValidationOperationDiagnostic | undefined;
        const runBoundReviewer = (input: Parameters<typeof runContainerReviewer>[0]) =>
          runContainerReviewer(input).catch((error: unknown) => {
            reviewOperationDiagnostic ??= isolatedReviewerDiagnostic(error);
            throw error;
          });
        if (skipPhases.includes('review')) {
          taskReview = null;
          reviewSkipReason = 'Skipped by profile configuration';
          reviewSkipKind = 'profile-skip';
        } else if (
          infrastructureFailure ||
          !tier1Pass ||
          factsStatus === 'fail' ||
          factsStatus === 'pending_human'
        ) {
          // Don't burn AI tokens reviewing code that doesn't build, lint, or
          // pass tests/facts — the agent will rewrite it on the next attempt.
          callbacks?.onPhaseStarted?.('review');
          taskReview = null;
          reviewSkipReason = infrastructureFailure
            ? 'Skipped — validation infrastructure failed'
            : factsStatus === 'pending_human'
              ? 'Skipped — required facts pending human decision'
              : factsStatus === 'fail'
                ? 'Skipped — required facts failed'
                : 'Skipped — earlier validation phases failed';
          reviewSkipKind = 'upstream-failed';
        } else {
          boundary?.assertVerified();
          await config.artifactSource?.verify();
          callbacks?.onPhaseStarted?.('review');
          onProgress?.('Running AI task review…');

          // Gather enriched context from the worktree (Tier 0+1)
          let reviewContext: ReviewContext | undefined;
          if (config.worktreePath && !config.artifactSource) {
            try {
              reviewContext = await gatherReviewContext(
                config.worktreePath,
                config.diff,
                config.startCommitSha,
              );
            } catch (err) {
              log?.warn({ err }, 'Failed to gather review context, proceeding without enrichment');
            }
          }

          const priorActive = activeLedgerEntries(config.priorReviewBatch);
          // The broad stochastic reviewer is a discovery gate for the first full
          // review only. Once a canonical batch exists, later attempts go directly
          // to the frozen council and ledger closure on the current HEAD.
          const useCanonicalCouncil =
            config.validationSuite === 'full' &&
            (config.priorReviewBatch !== undefined || config.councilOnly === true);
          // Packet-only reviewers cannot recover omitted source with tools. Reject
          // known incomplete input before either broad review or canonical council;
          // never let a stochastic pass or a repeated call turn it into evidence.
          const incompleteInput =
            config.reviewerExecutor &&
            (hasTruncatedReviewDiff(config.diff ?? '') ||
              Buffer.byteLength(config.diff ?? '') > MAX_ISOLATED_REVIEW_INPUT_BYTES ||
              (!useCanonicalCouncil &&
                Buffer.byteLength(buildReviewPrompt(config, reviewContext)) >
                  MAX_ISOLATED_REVIEW_INPUT_BYTES));
          const inputFailure =
            'Review failed: incomplete isolated reviewer input (truncated or oversized packet); complete bounded source capture is required.';
          const priorCleanupBlocker = incompleteInput
            ? null
            : await config.confirmPriorReviewerCleanup?.();
          checkAbort();
          if (incompleteInput) {
            infrastructureFailure = {
              phase: 'review',
              code: 'REVIEW_INPUT_UNAVAILABLE',
              message: inputFailure,
              retryable: false,
            };
          }
          let reviewRun: Awaited<ReturnType<typeof runTaskReview>> = priorCleanupBlocker
            ? {
                result: null,
                requiredReviewUnavailable: true,
                skipReason: `Review failed: ${REVIEW_ADMISSION_BLOCKED}: ${priorCleanupBlocker}. Inspect \`ap reviewer-runs ${config.podId}\`.`,
              }
            : incompleteInput
              ? {
                  requiredReviewUnavailable: true,
                  skipReason: inputFailure,
                  result: {
                    status: 'fail',
                    reasoning: inputFailure,
                    issues: [],
                    model: config.reviewerModel ?? 'auto',
                    screenshots: [],
                    diff: config.diff,
                  },
                }
              : useCanonicalCouncil
                ? {
                    result: {
                      status: 'pass' as const,
                      reasoning: 'Running canonical frozen council and prior-finding closure.',
                      issues: [],
                      model: config.reviewerModel ?? 'auto',
                      screenshots: [],
                      diff: config.diff,
                    },
                  }
                : await runTaskReview(containerManager, config, log, reviewContext);
          // A timed-out reviewer leaves unmeasured usage that blocks the next reservation until an
          // operator reconciles it; retrying would only produce a misleading second failure.
          const retryBlocker =
            !useCanonicalCouncil && isReviewInfrastructureFailure(reviewRun)
              ? (config.reviewerExecutor?.retryBlocker?.() ?? null)
              : null;
          if (retryBlocker) {
            log?.warn(
              {
                podId: config.podId,
                attempt: config.attempt,
                reviewSkipReason: reviewRun.skipReason,
                retryBlocker,
              },
              'Review infrastructure failure; retry blocked until reviewer run is reconciled',
            );
            if (reviewRun.skipReason)
              reviewRun = {
                ...reviewRun,
                skipReason: `${reviewRun.skipReason} — ${REVIEW_RETRY_BLOCKED}: ${retryBlocker}. Inspect \`ap reviewer-runs ${config.podId}\`.`,
              };
          } else if (
            !config.verifyFreshSavedSource &&
            !useCanonicalCouncil &&
            isReviewInfrastructureFailure(reviewRun)
          ) {
            log?.warn(
              {
                podId: config.podId,
                attempt: config.attempt,
                reviewSkipReason: reviewRun.skipReason,
              },
              'Review infrastructure failure; retrying Review once',
            );
            onProgress?.('Review infrastructure failure — retrying Review once…');
            const retryRun = await runTaskReview(
              containerManager,
              { ...config, preSubmitReview: null },
              log,
              reviewContext,
            );
            reviewRun = {
              ...retryRun,
              tokenUsage: combineReviewTokenUsage(
                config.reviewerModel ?? 'auto',
                reviewRun.tokenUsage,
                retryRun.tokenUsage,
              ),
            };
          }
          reviewOperationDiagnostic = reviewRun.operationDiagnostic;
          taskReview = reviewRun.result;
          reviewTokenUsage = reviewRun.tokenUsage;
          reviewSkipReason = reviewRun.skipReason;
          if (reviewRun.budgetRefusal)
            callbacks?.onReviewerBudgetRefused?.(reviewRun.budgetRefusal);
          // Every full-suite review ends with one canonical frozen council. On
          // retries this is the first and only stochastic review authority.
          if (
            taskReview &&
            !reviewRun.requiredReviewUnavailable &&
            config.validationSuite === 'full'
          ) {
            const readSelectedSource = async () => {
              if (config.artifactSource) {
                await config.artifactSource.verify();
                return `artifact:${config.artifactSource.sha256}`;
              }
              return readReviewHead(config.worktreePath, config.startCommitSha);
            };
            const reviewedHead = await readSelectedSource();
            const frozenDiff = boundedReviewPacketString(config.diff, 1_000_000);
            const packet = createFrozenReviewPacket({
              // The identity must attest to the exact bounded, sanitized bytes every axis receives.
              diff: frozenDiff,
              reviewedHead,
              task: boundedReviewPacketString(config.task, 40_000),
              context: boundedReviewPacketText({
                plan: config.plan,
                taskSummary: config.taskSummary,
                ...(config.historicalDeferredChecks?.length
                  ? {
                      historicalDeferredChecks: {
                        notice:
                          'Historical worker-reported NOT-RUN context only, not current passing evidence, waivers or repair receipts. Required facts and configured gates still apply independently.',
                        reports: config.historicalDeferredChecks,
                      },
                    }
                  : {}),
                reviewContext,
              }),
              executableContract: boundedReviewPacketText(config.contract),
              initialFindings: initialBroadFindings(taskReview),
              validationSummary: boundedReviewPacketText({
                lint: lintResult.status,
                sast: sastResult.status,
                build: buildResult.status,
                test: testResult.status,
                health: healthResult.status,
                pages: pagesStatus,
              }),
              factSummary: boundedReviewPacketText(factValidation),
              promptVersion: 'review-council-v1',
              schemaVersion: 'structured-finding-v2',
            });
            const councilTimeoutMs = config.reviewTimeout ?? 300_000;
            const reviewProgressStartedAt = new Date().toISOString();
            const reviewProgressStartedMs = Date.now();
            // Axes, synthesis, and (for repair runs) closure each have an
            // independent bounded reviewer phase.
            const reviewGuardrailMs = councilTimeoutMs * (priorActive.length > 0 ? 3 : 2);
            const reviewProgressAxes: ReviewProgressAxis[] = REVIEW_AXES.map((axis) => ({
              axis,
              status: 'queued',
              attempt: 0,
            }));
            const emitReviewProgress = (stage: ReviewProgressSnapshot['stage']) => {
              const now = new Date();
              callbacks?.onReviewProgress?.({
                attempt: config.attempt,
                startedAt: reviewProgressStartedAt,
                updatedAt: now.toISOString(),
                elapsedMs: now.getTime() - reviewProgressStartedMs,
                guardrailMs: reviewGuardrailMs,
                stage,
                axes: reviewProgressAxes.map((axis) => ({ ...axis })),
              });
            };
            let budgetRefusal: string | undefined;
            const recordBudgetRefusal = (
              error: ReviewerBudgetAdmissionError,
              operation: string,
            ) => {
              budgetRefusal = councilBudgetRefusal(operation, error);
              callbacks?.onReviewerBudgetRefused?.(error);
            };
            const batch = await runReviewBatch({
              onBudgetRefused: recordBudgetRefusal,
              packet,
              concurrency: config.artifactSource && config.reviewerExecutor ? 1 : 3,
              model: config.reviewerModel ?? 'auto',
              readHead: readSelectedSource,
              timeoutMs: councilTimeoutMs,
              onProgress: ({
                stage,
                axis,
                attempt,
                status,
                elapsedMs,
                durationMs,
                failureKind,
              }) => {
                if (stage === 'axes' && axis) {
                  const current = reviewProgressAxes.find((candidate) => candidate.axis === axis);
                  if (current) {
                    current.attempt = attempt;
                    current.status =
                      status === 'started'
                        ? 'running'
                        : status === 'skipped'
                          ? 'unavailable'
                          : status;
                    if (durationMs !== undefined) current.durationMs = durationMs;
                    if (failureKind !== undefined) current.failureKind = failureKind;
                  }
                }
                emitReviewProgress(stage);
                const elapsedSeconds = Math.ceil(elapsedMs / 1_000);
                const progressSubject = axis ?? stage;
                if (status === 'started') {
                  onProgress?.(
                    `Frozen review council: ${progressSubject} attempt ${attempt} started (${elapsedSeconds}s elapsed)`,
                  );
                } else if (status === 'skipped') {
                  onProgress?.(
                    `Frozen review council: ${progressSubject} skipped after another reservation was refused`,
                  );
                } else {
                  onProgress?.(
                    `Frozen review council: ${progressSubject} attempt ${attempt} ${status} (${elapsedSeconds}s elapsed)`,
                  );
                }
                log?.info(
                  { podId: config.podId, stage, axis, attempt, status, elapsedMs },
                  'Frozen review council progress',
                );
              },
              execute: async (prompt, _label, timeoutMs, outputContract) =>
                runBoundReviewer({
                  executor: config.reviewerExecutor,
                  beforeLaunch: config.beforeReviewerLaunch,
                  podId: config.podId,
                  containerId: config.containerId,
                  containerManager,
                  profile: {
                    modelProvider: config.reviewerProvider ?? 'anthropic',
                    providerCredentials: config.reviewerProviderCredentials ?? null,
                  },
                  model: config.reviewerModel ?? 'auto',
                  prompt,
                  ...(config.reviewerExecEnv ? { env: config.reviewerExecEnv } : {}),
                  timeout: timeoutMs,
                  logger: log,
                  outputContract,
                }),
              synthesize: async (prompt, _label, timeoutMs, outputContract) =>
                runBoundReviewer({
                  executor: config.reviewerExecutor,
                  beforeLaunch: config.beforeReviewerLaunch,
                  podId: config.podId,
                  containerId: config.containerId,
                  containerManager,
                  profile: {
                    modelProvider: config.reviewerProvider ?? 'anthropic',
                    providerCredentials: config.reviewerProviderCredentials ?? null,
                  },
                  model: config.reviewerModel ?? 'auto',
                  prompt,
                  ...(config.reviewerExecEnv ? { env: config.reviewerExecEnv } : {}),
                  timeout: timeoutMs,
                  logger: log,
                  outputContract,
                }),
            });
            emitReviewProgress(priorActive.length > 0 && !budgetRefusal ? 'closure' : 'finalizing');
            const repair = await readRepairDelta(
              config.worktreePath,
              config.podId,
              config.priorReviewBatch?.reviewedHead ?? 'unavailable',
              reviewedHead,
            );
            let closure: ReturnType<typeof parseClosureVerification> | undefined;
            let closureTokenUsage: TaskReviewResult['tokenUsage'];
            if (priorActive.length > 0) {
              if (batch.infrastructureUnavailable) {
                closure = {
                  status: 'unavailable' as const,
                  decisions: [],
                  reason:
                    budgetRefusal ??
                    'Skipped because a required frozen review axis was unavailable',
                };
              } else if (repair.status !== 'available') {
                closure = { status: 'unavailable' as const, decisions: [], reason: repair.reason };
              } else {
                let closureChunk = 0;
                let closureAttempt = 0;
                try {
                  const decisions = [];
                  const frozenClosureDelta = boundedClosureRepairDelta(repair.diff ?? frozenDiff);
                  // Axis discovery/synthesis and prior-finding closure are distinct
                  // reviewer phases. Closure must not inherit an already-spent council
                  // deadline or repaired findings can remain open without adjudication.
                  const closureDeadline = Date.now() + councilTimeoutMs;
                  for (const chunk of closureVerificationChunks(priorActive)) {
                    closureChunk++;
                    for (closureAttempt = 1; closureAttempt <= 2; closureAttempt++) {
                      const closureTimeout = closureDeadline - Date.now();
                      if (closureTimeout <= 0) {
                        throw new Error(
                          'frozen review council deadline exceeded before closure verification',
                        );
                      }
                      const response = await runBoundReviewer({
                        executor: config.reviewerExecutor,
                        beforeLaunch: config.beforeReviewerLaunch,
                        podId: config.podId,
                        containerId: config.containerId,
                        containerManager,
                        profile: {
                          modelProvider: config.reviewerProvider ?? 'anthropic',
                          providerCredentials: config.reviewerProviderCredentials ?? null,
                        },
                        model: config.reviewerModel ?? 'auto',
                        prompt: `${closurePrompt(chunk, frozenClosureDelta)}${
                          closureAttempt === 2
                            ? '\nCorrection required: return only JSON satisfying the supplied closure response schema.'
                            : ''
                        }`,
                        ...(config.reviewerExecEnv ? { env: config.reviewerExecEnv } : {}),
                        // Closure has its own bounded deadline; container timeout
                        // termination still happens before retrying.
                        timeout: closureTimeout,
                        logger: log,
                        outputContract: reviewClosureOutputContract,
                      });
                      closureTokenUsage = combineReviewTokenUsage(
                        config.reviewerModel ?? 'auto',
                        closureTokenUsage,
                        response.tokenUsage,
                      );
                      const parsed = parseClosureVerification(
                        response.stdout,
                        chunk,
                        frozenClosureDelta,
                      );
                      if (parsed.status === 'completed') {
                        decisions.push(...parsed.decisions);
                        break;
                      }
                      if (closureAttempt === 2 || parsed.status !== 'invalid') closure = parsed;
                    }
                    if (closure) break;
                  }
                  closure ??= { status: 'completed' as const, decisions };
                } catch (error) {
                  if (error instanceof ReviewerBudgetAdmissionError) {
                    recordBudgetRefusal(
                      error,
                      `closure chunk ${closureChunk} (attempt ${closureAttempt})`,
                    );
                    batch.infrastructureUnavailable = true;
                    batch.quality = 'degraded';
                    batch.degradationReasons = [...(batch.degradationReasons ?? []), error.code];
                  }
                  closure = {
                    status: 'unavailable' as const,
                    decisions: [],
                    reason:
                      budgetRefusal ??
                      (error instanceof Error
                        ? error.message.slice(0, 500)
                        : 'closure reviewer unavailable'),
                  };
                }
              }
            }
            // Canonical structured records are authoritative. First-gate inputs
            // become provenance when safely merged; only unmatched inputs remain
            // independent fail-closed fallback blockers in a degraded council.
            // A genuinely clean, complete first gate supersedes historical
            // overflow. Any other result carries the bounded blocker forward.
            const firstGateOverflow =
              taskReview.firstGateOverflow ??
              (!budgetRefusal && taskReview.status === 'pass' && taskReview.issues.length === 0
                ? undefined
                : config.priorReviewBatch?.firstGateOverflow);
            const canonicalSources = new Map<string, string[]>();
            for (const finding of batch.accepted) canonicalSources.set(finding.id, [finding.id]);
            for (const merge of batch.merged) {
              const existing = canonicalSources.get(merge.finding.id) ?? [];
              canonicalSources.set(merge.finding.id, [
                ...new Set([...existing, ...merge.sourceIds]),
              ]);
            }
            const initialIds = new Set(batch.initialFindings.map((finding) => finding.id));
            const representedInitialIds = new Set([
              ...batch.merged.flatMap((merge) =>
                merge.sourceIds.filter((id) => initialIds.has(id)),
              ),
              ...batch.rejected.flatMap((rejection) =>
                rejection.sourceIds.filter((id) => initialIds.has(id)),
              ),
            ]);
            const ledgerCurrent = [
              ...batch.accepted.map((finding) => ({
                finding,
                sourceIds: canonicalSources.get(finding.id) ?? [finding.id],
              })),
              ...(batch.quality === 'degraded'
                ? initialBroadLedgerFindings(taskReview)
                    .filter((finding) => !representedInitialIds.has(finding.id))
                    .map((finding) => ({ finding, sourceIds: [finding.id] }))
                : []),
            ];
            const ledger = reconcileReviewLedger(config.priorReviewBatch, ledgerCurrent, closure, {
              reviewedHead,
              ...(repair.diffHash ? { repairDiffHash: repair.diffHash } : {}),
              // Once a pod is repairing a canonical finding set, later council
              // sampling may close or regress those identities but cannot grow
              // the contract with unrelated findings discovered stochastically.
              freezeFindingSet: priorActive.length > 0,
            });
            batch.ledger = ledger;
            if (firstGateOverflow) batch.firstGateOverflow = firstGateOverflow;
            batch.repairDelta = {
              status: repair.status,
              fromHead: repair.fromHead,
              toHead: repair.toHead,
              ...(repair.diffHash ? { diffHash: repair.diffHash } : {}),
              ...(repair.reason ? { reason: repair.reason } : {}),
            };
            if (closure) batch.closureVerification = closure;
            emitReviewProgress('finalizing');
            // A healthy council is authoritative: it may reject a broad discovery
            // finding that no frozen-head axis can support. Degraded council runs
            // remain fail-closed and preserve unmatched discovery findings above.
            const ledgerIssues = activeLedgerFindings(ledger).map((finding) =>
              'source' in finding
                ? finding.issue
                : `[${finding.severity}] ${finding.path}${finding.line ? `:${finding.line}` : ''} — ${finding.claim}`,
            );
            // Once the council runs, its canonical active ledger is the sole
            // flattened issue and verdict source.
            const issues = [
              ...new Set([
                ...ledgerIssues,
                ...(firstGateOverflow ? [FIRST_GATE_OVERFLOW_PREFIX] : []),
              ]),
            ];
            taskReview = {
              ...taskReview,
              status:
                batch.quality === 'degraded' ||
                batch.firstGateOverflow !== undefined ||
                issues.length > 0 ||
                closure?.status === 'invalid' ||
                closure?.status === 'unavailable'
                  ? 'fail'
                  : 'pass',
              reasoning:
                budgetRefusal ??
                (batch.quality === 'degraded'
                  ? `Frozen review council degraded: ${(batch.degradationReasons ?? []).join(', ') || 'required validation failed'}.`
                  : taskReview.reasoning),
              issues,
              reviewBatch: batch,
              tokenUsage: combineReviewTokenUsage(
                config.reviewerModel ?? 'auto',
                reviewRun.tokenUsage,
                batch.tokenUsage,
                closureTokenUsage,
              ),
            };
            reviewTokenUsage = taskReview.tokenUsage;
            if (budgetRefusal) {
              reviewSkipReason = budgetRefusal;
              reviewSkipKind = 'review-failed';
              // The canonical-only seed is not a verdict. Surface only a gate
              // failure if no review completed and there is no ledger to retain.
              if (
                useCanonicalCouncil &&
                !batch.axes.some((axis) => axis.status === 'completed') &&
                !ledger.length &&
                !firstGateOverflow
              )
                taskReview = null;
            }
          }
          if (
            (taskReview === null || reviewRun.requiredReviewUnavailable) &&
            reviewRun.skipReason
          ) {
            reviewSkipKind = classifyReviewSkipKind(reviewRun.skipReason);
          }
        }
        if (
          !infrastructureFailure &&
          (reviewSkipKind === 'review-failed' || reviewSkipKind === 'review-timeout')
        ) {
          infrastructureFailure = {
            phase: 'review',
            code: 'REVIEW_UNAVAILABLE',
            message: reviewSkipReason ?? 'Required reviewer did not produce a conclusive result.',
            // The reviewer owns its bounded inner retry. Do not add another
            // validation/inference replay after it stops or requires reconciliation.
            retryable: false,
          };
        }
        // Map 'uncertain' to 'pass' for the chip status — the detail view shows the full result.
        // Missing review output from a timeout/infra failure is a failed Review phase, not a skip.
        const reviewStatus: 'pass' | 'fail' | 'skip' =
          taskReview === null
            ? reviewSkipKind === 'review-failed' || reviewSkipKind === 'review-timeout'
              ? 'fail'
              : 'skip'
            : taskReview.status === 'fail'
              ? 'fail'
              : 'pass';
        callbacks?.onPhaseCompleted?.('review', reviewStatus, taskReview);

        // ── Phase 9: Overall result ──────────────────────────────────
        // Advisory Browser QA runs after the daemon has created/carry-forwarded
        // the PR. Keeping it out of `validate()` makes advisory evidence
        // nonblocking in both result semantics and scheduling.
        const pagesPass = pagesStatus !== 'fail';
        const healthOk = healthResult.status === 'pass' || healthResult.status === 'skip';
        const smokeStatus =
          !buildBlocked &&
          !buildResult.infrastructureFailure &&
          buildResult.status === 'pass' &&
          healthOk &&
          pagesPass
            ? ('pass' as const)
            : ('fail' as const);

        const factsFailed =
          factValidation !== null &&
          (factValidation.status === 'fail' || factValidation.status === 'pending_human');
        // Review is a validation gate. Explicit profile skips and no-change
        // short-circuits are non-blocking, but timeout/infra failures are not
        // allowed to merge unchecked.
        const isReviewBlocker =
          reviewSkipKind === 'review-failed' || reviewSkipKind === 'review-timeout';
        const overall =
          !infrastructureFailure &&
          tier1Pass &&
          !factsFailed &&
          ((taskReview === null && !isReviewBlocker) || taskReview?.status === 'pass')
            ? ('pass' as const)
            : ('fail' as const);

        const duration = Date.now() - startTime;
        const { infrastructureFailure: _testInfrastructureFailure, ...storedTestResult } =
          testResult;
        const { infrastructureFailure: _lintInfrastructureFailure, ...storedLintResult } =
          lintResult;
        const { infrastructureFailure: _sastInfrastructureFailure, ...storedSastResult } =
          sastResult;
        const { infrastructureFailure: _buildInfrastructureFailure, ...storedBuildResult } =
          buildResult;
        const { infrastructureFailure: _healthInfrastructureFailure, ...storedHealthResult } =
          infrastructureAwareHealth;

        if (!infrastructureFailure || infrastructureFailure.phase === 'review')
          boundary?.assertVerified();
        return {
          podId: config.podId,
          attempt: config.attempt,
          timestamp: new Date().toISOString(),
          validationSuite: config.validationSuite,
          setup: setupResult,
          smoke: {
            status: smokeStatus,
            build:
              buildBlocked ||
              buildResult.infrastructureFailure?.code === 'EXEC_EXIT_UNVERIFIED' ||
              buildResult.infrastructureFailure?.code === 'EXEC_NOT_DISPATCHED'
                ? { ...storedBuildResult, status: 'skip' }
                : storedBuildResult,
            health: storedHealthResult,
            pages,
          },
          test: storedTestResult,
          lint: storedLintResult,
          sast: storedSastResult,
          ...(completed.dependencyAudit && { dependencyAudit: completed.dependencyAudit }),
          factValidation,
          taskReview,
          ...(reviewTokenUsage && { reviewTokenUsage }),
          advisoryBrowserQa: null,
          reviewSkipReason,
          reviewSkipKind,
          ...(infrastructureFailure && { infrastructureFailure }),
          ...(overall === 'fail' &&
            reviewOperationDiagnostic && {
              operationDiagnostic: reviewOperationDiagnostic,
            }),
          overall,
          duration,
        };
      } catch (err) {
        if (err instanceof ValidationInterruptedError) {
          if (!infrastructureFailure) boundary?.assertVerified();
          const reason = crashController.signal.aborted ? 'app-crashed' : 'user';
          log?.info({ podId: config.podId, reason }, 'Validation interrupted');
          const interrupted = makeInterruptedResult(config, startTime, err.message);
          // An abort is not termination evidence and cannot erase a native failure.
          return infrastructureFailure
            ? { ...interrupted, ...completed, infrastructureFailure, overall: 'fail' }
            : interrupted;
        }
        throw err;
      } finally {
        stopMonitor?.();
      }
    },

    async runAdvisoryBrowserQa(
      config: ValidationEngineConfig,
      blockingResult: ValidationResult,
      onProgress?: (message: string) => void,
      signal?: AbortSignal,
      callbacks?: ValidationPhaseCallbacks,
    ): Promise<AdvisoryBrowserQaResult | null> {
      const containerManager = baseContainerManager;
      const skipPhases = config.skipPhases ?? [];

      function checkAbort(): void {
        if (signal?.aborted) throw new ValidationInterruptedError('Validation interrupted by user');
      }

      checkAbort();
      if (!config.advisoryBrowserQaEnabled || blockingResult.overall !== 'pass') {
        return null;
      }

      if (skipPhases.includes('advisory')) {
        const advisoryBrowserQa: AdvisoryBrowserQaResult = {
          status: 'skip',
          reasoning: 'profile-skip',
          observations: [],
          screenshots: [],
          durationMs: 0,
        };
        callbacks?.onPhaseCompleted?.('advisory', 'skip', advisoryBrowserQa);
        return advisoryBrowserQa;
      }

      if (shouldRunAdvisoryBrowserQa(config, blockingResult.smoke.health, true)) {
        callbacks?.onPhaseStarted?.('advisory');
        onProgress?.('Running advisory browser QA…');
        const advisoryBrowserQa = await runAdvisoryBrowserQa({
          podId: config.podId,
          task: config.task,
          baseUrl: config.previewUrl,
          contract: config.contract,
          reviewerModel: config.reviewerModel,
          reviewerProvider: config.reviewerProvider,
          reviewerProviderCredentials: config.reviewerProviderCredentials,
          containerManager,
          containerId: config.containerId,
          ...(config.reviewerExecEnv ? { reviewerExecEnv: config.reviewerExecEnv } : {}),
          reviewerExecutor: config.reviewerExecutor,
          hostBrowserRunner,
          screenshotStore,
          logger: log,
          onProgress,
        });
        checkAbort();
        callbacks?.onPhaseCompleted?.(
          'advisory',
          advisoryBrowserQa.status === 'fail' ? 'fail' : 'pass',
          advisoryBrowserQa,
        );
        return advisoryBrowserQa;
      }

      if (hasNoContractChecklist(config)) {
        callbacks?.onPhaseStarted?.('advisory');
        const advisoryBrowserQa: AdvisoryBrowserQaResult = {
          status: 'skip',
          reasoning: 'no-contract-checklist',
          observations: [],
          screenshots: [],
          durationMs: 0,
        };
        callbacks?.onPhaseCompleted?.('advisory', 'skip', advisoryBrowserQa);
        return advisoryBrowserQa;
      }

      return null;
    },
  };
}

/** Return a partial interrupted ValidationResult (phase-complete data preserved) */
function makeSetupFailedResult(
  config: ValidationEngineConfig,
  startTime: number,
  setupResult: import('@autopod/shared').SetupResult,
  infrastructureFailure?: ValidationInfrastructureFailure,
): ValidationResult {
  return {
    podId: config.podId,
    attempt: config.attempt,
    timestamp: new Date().toISOString(),
    validationSuite: config.validationSuite,
    setup: setupResult,
    smoke: {
      status: 'fail',
      build: { status: 'skip', output: '', duration: 0 },
      health: {
        status: 'skip',
        url: getHealthCheckUrl(config),
        responseCode: null,
        duration: 0,
      },
      pages: [],
    },
    test: { status: 'skip', duration: 0 },
    lint: { status: 'skip', output: '', duration: 0 },
    sast: { status: 'skip', output: '', duration: 0 },
    ...(config.dependencyAudit &&
      !config.reviewOnly && {
        dependencyAudit: incompleteDependencyAudit(config.dependencyAudit.failOn),
      }),
    factValidation: { status: 'skip', results: [] },
    taskReview: null,
    reviewSkipReason: infrastructureFailure
      ? 'Skipped — validation infrastructure failed'
      : 'Skipped — validation setup failed',
    reviewSkipKind: infrastructureFailure ? 'upstream-failed' : undefined,
    ...(infrastructureFailure && { infrastructureFailure }),
    overall: 'fail',
    duration: Date.now() - startTime,
  };
}

function makeInterruptedResult(
  config: ValidationEngineConfig,
  startTime: number,
  reason = 'Validation interrupted by user',
): ValidationResult {
  return {
    podId: config.podId,
    attempt: config.attempt,
    timestamp: new Date().toISOString(),
    validationSuite: config.validationSuite,
    smoke: {
      status: 'fail',
      build: { status: 'skip', output: '', duration: 0 },
      health: {
        status: 'fail',
        url: getHealthCheckUrl(config),
        responseCode: null,
        duration: 0,
      },
      pages: [],
    },
    test: { status: 'skip', duration: 0 },
    factValidation: { status: 'skip', results: [] },
    taskReview: null,
    reviewSkipReason: reason,
    reviewSkipKind: 'upstream-failed',
    overall: 'fail',
    duration: Date.now() - startTime,
  };
}

function hasNoContractChecklist(config: ValidationEngineConfig): boolean {
  return (
    (config.contract?.scenarios.length ?? 0) === 0 &&
    (config.contract?.humanReview.length ?? 0) === 0
  );
}

function shouldRunAdvisoryBrowserQa(
  config: ValidationEngineConfig,
  healthResult: HealthResult,
  blockingChecksGreen: boolean,
): boolean {
  return (
    config.advisoryBrowserQaEnabled === true &&
    config.hasWebUi !== false &&
    healthResult.status === 'pass' &&
    blockingChecksGreen &&
    !hasNoContractChecklist(config)
  );
}

function getHealthCheckUrl(config: ValidationEngineConfig): string {
  const base =
    config.webProbeMode === 'container'
      ? (config.containerBaseUrl ?? config.previewUrl)
      : config.previewUrl;
  return base + config.healthPath;
}

function isHealthyStatus(responseCode: number | null): boolean {
  return responseCode !== null && responseCode >= 200 && responseCode < 300;
}

/**
 * Poll the health URL every 5 seconds after the app passes its initial health check.
 * If the app becomes unreachable (2 consecutive failures), fires `onCrash` once.
 * Returns a stop function — call it when validation finishes.
 */
/** @internal Exported for testing. */
export function startAppStabilityMonitor(
  probe: string | (() => Promise<boolean>),
  onCrash: () => void,
): () => void {
  let stopped = false;
  let consecutiveFailures = 0;
  const POLL_INTERVAL_MS = 5_000;
  const FAILURE_THRESHOLD = 2;
  const probeOnce =
    typeof probe === 'string'
      ? async () => {
          const response = await fetch(probe, { signal: AbortSignal.timeout(3_000) });
          return response.status >= 200 && response.status < 300;
        }
      : probe;

  const poll = async () => {
    // Initial delay — give the app a moment to settle after health check
    await sleep(POLL_INTERVAL_MS);

    while (!stopped) {
      try {
        if (await probeOnce()) {
          consecutiveFailures = 0;
        } else {
          consecutiveFailures++;
        }
      } catch {
        consecutiveFailures++;
      }

      if (consecutiveFailures >= FAILURE_THRESHOLD) {
        if (!stopped) onCrash();
        break;
      }

      await sleep(POLL_INTERVAL_MS);
    }
  };

  // Fire-and-forget — errors are intentionally swallowed (onCrash handles them)
  poll().catch(() => {});

  return () => {
    stopped = true;
  };
}

// ── Build phase ─────────────────────────────────────────────────────────────

/**
 * Parse warning count from build output.
 *
 * Many toolchains (notably `dotnet build` with Roslyn analyzers) report warnings
 * in their output while still exiting 0 when project policy allows them. This
 * helper recognises common "succeeded with N warning(s)" summary patterns so
 * validation can surface the count as diagnostics without second-guessing the
 * build tool's pass/fail policy.
 *
 * Strategy:
 *   1. MSBuild's authoritative "Build succeeded with N warning(s)" trailing line
 *   2. Sum of per-project "succeeded with N warning(s)" lines (when no trailer)
 *   3. Per-line "path(line,col): warning CODE:" fallback for truncated output
 *
 * Returns 0 when nothing matches — the caller treats that as no detectable
 * warnings (not as confirmation that the build was clean).
 */
export function parseWarningCount(output: string): number {
  const buildSummary = output.match(/Build succeeded with (\d+) warning\(s\)/);
  if (buildSummary?.[1]) return Number(buildSummary[1]);

  const perProject = [...output.matchAll(/succeeded with (\d+) warning\(s\)/g)];
  if (perProject.length > 0) {
    return perProject.reduce((acc, m) => acc + Number(m[1] ?? 0), 0);
  }

  // Anchored on "path(line,col): warning CODE:" so a path that happens to
  // contain the substring "warning" doesn't trigger a false positive.
  const lineRegex = /^\s*\S+\([\d,]+\):\s*warning\s+[A-Z]+\d+:/gm;
  return (output.match(lineRegex) || []).length;
}

async function repairDockerBuildBinaries(
  containerManager: ContainerManager,
  config: ValidationEngineConfig,
  buildCwd: string,
  log?: Logger,
) {
  // Heal 0-byte .bin stubs before the build — the agent may have run
  // `npm install --ignore-scripts` which leaves empty, non-executable stubs.
  const stubCheck = await containerManager
    .execInContainer(
      config.containerId,
      [
        'sh',
        '-c',
        `find ${buildCwd} -path "*/node_modules/.bin/*" -empty -print 2>/dev/null | head -1`,
      ],
      { timeout: 5_000 },
    )
    .catch(() => null);
  if (stubCheck?.stdout?.trim()) {
    log?.info('0-byte .bin stubs found before build — running npm rebuild');
    const rebuildCommand =
      "find /workspace -path '*/node_modules/.bin/*' -empty -print 2>/dev/null | awk -F'/node_modules/' '{print $1}' | sort -u | while read -r dir; do [ -f \"$dir/package.json\" ] && (cd \"$dir\" && npm rebuild 2>&1); done";
    await containerManager
      .execInContainer(
        config.containerId,
        config.nonSecretExecEnv === undefined
          ? ['sh', '-c', rebuildCommand]
          : wrapValidationExecCommand(rebuildCommand, config.extraExecEnv, config.nonSecretExecEnv),
        { timeout: 120_000, ...(config.extraExecEnv ? { env: config.extraExecEnv } : {}) },
      )
      .catch((err: unknown) =>
        log?.warn(
          { err },
          'pre-build npm rebuild failed — build may still encounter Permission denied errors',
        ),
      );
  }

  // Fix non-executable binaries (distinct from 0-byte stubs — files that exist but lack +x).
  // The agent may have installed packages during its run; npm doesn't always set execute bits
  // on native platform binaries (e.g. @esbuild/linux-arm64/bin/esbuild) on Docker Desktop for Mac.
  await containerManager
    .execInContainer(
      config.containerId,
      [
        'sh',
        '-c',
        `find ${buildCwd} \\( -path "*/node_modules/.bin/*" -o -path "*/node_modules/*/bin/*" \\) -type f -not -empty -not -perm /111 -exec chmod a+rx {} + 2>/dev/null || true`,
      ],
      { timeout: 10_000, user: 'root' },
    )
    .catch(() => null);
}

async function runBuild(
  containerManager: ContainerManager,
  config: ValidationEngineConfig,
  log?: Logger,
) {
  if (!config.buildCommand) {
    log?.info('no build command configured, skipping build');
    return { status: 'pass' as const, output: '', duration: 0 };
  }

  const buildStart = Date.now();
  log?.info({ buildCommand: config.buildCommand }, 'running build');

  const buildCwd = config.buildWorkDir ? `/workspace/${config.buildWorkDir}` : '/workspace';
  // A lost buffered acknowledgement can fence sandbox validation before the build starts.
  if (config.executionTarget !== 'sandbox') {
    await repairDockerBuildBinaries(containerManager, config, buildCwd, log);
  }

  let result: { stdout: string; stderr: string; exitCode: number };
  try {
    result = await runValidationCommand(
      containerManager,
      config.executionTarget,
      config.containerId,
      wrapValidationExecCommand(config.buildCommand, config.extraExecEnv, config.nonSecretExecEnv),
      {
        cwd: buildCwd,
        timeout: config.buildTimeout ?? 300_000,
        ...(config.extraExecEnv ? { env: config.extraExecEnv } : {}),
      },
    );
  } catch (err) {
    const duration = Date.now() - buildStart;
    const partial = (err as { partialOutput?: string })?.partialOutput ?? '';
    const message = err instanceof Error ? err.message : String(err);
    const infrastructureFailure = classifyValidationInfrastructureFailure(
      'build',
      err,
      config.executionTarget,
    );
    if (infrastructureFailure) {
      log?.warn(
        { err, duration, infrastructureFailure },
        'build command could not run because validation infrastructure failed',
      );
      return {
        status: 'pass' as const,
        output: validationInfrastructureOutput(err, partial),
        duration,
        infrastructureFailure,
      };
    }
    const timedOut = /timed?\s*out|timeout/i.test(message);
    log?.warn({ err, duration }, timedOut ? 'build timed out' : 'build execution failed');
    return {
      status: 'fail' as const,
      output: interruptedOutput(message, partial),
      duration,
    };
  }

  const duration = Date.now() - buildStart;
  const rawOutput = `${result.stdout}\n${result.stderr}`.trim();
  const status = result.exitCode === 0 ? ('pass' as const) : ('fail' as const);
  const warningCount = parseWarningCount(rawOutput);

  // A kill is a runner failure requiring investigation. Exit 137 and a trailing
  // "Killed" cannot establish OOM: the child may have deliberately sent SIGKILL.
  const commandInfrastructureFailure = classifyCommandResourceFailure(
    'build',
    result,
    config.executionTarget,
  );
  let output = rawOutput;
  let infrastructureFailure: ValidationInfrastructureFailure | undefined;
  if (status === 'fail' && commandInfrastructureFailure) {
    infrastructureFailure = commandInfrastructureFailure;
    const hint = infrastructureFailure.message;
    output = `${hint}\n\n--- build output ---\n${rawOutput}`;
    log?.warn(
      { exitCode: result.exitCode, duration, infrastructureFailure },
      'build encountered a validation process or resource failure',
    );
  } else if (status === 'fail') {
    log?.warn({ exitCode: result.exitCode, duration }, 'build failed');
  } else if (warningCount > 0) {
    // The project owns warning policy (`TreatWarningsAsErrors`, `NoWarn`,
    // `WarningsNotAsErrors`, etc.). If those policies want a warning to fail
    // the build, the build command must exit non-zero; Autopod only records the
    // warning count here so diagnostics remain visible.
    log?.info({ warningCount, duration }, 'build passed with warnings');
  } else {
    log?.info({ duration }, 'build passed');
  }

  return {
    status,
    output: boundOutput(output), // Cap size, keeping both ends
    duration,
    warningCount,
    infrastructureFailure,
  };
}

// ── Test phase ───────────────────────────────────────────────────────────────

async function runTests(
  containerManager: ContainerManager,
  config: ValidationEngineConfig,
  log?: Logger,
): Promise<TestRunResult> {
  if (!config.testCommand) {
    log?.info('no test command configured, skipping tests');
    return { status: 'skip' as const, duration: 0 };
  }

  const testStart = Date.now();
  log?.info({ testCommand: config.testCommand }, 'running tests');

  const testCwd = config.buildWorkDir ? `/workspace/${config.buildWorkDir}` : '/workspace';
  await config.assertTestMemoryCurrent?.();
  let memory: Awaited<ReturnType<typeof prepareTestMemory>>;
  try {
    memory = await prepareTestMemory(containerManager, config, config.assertTestMemoryOwnership);
  } catch (error) {
    if (config.requiredTestMemory) throw error;
    log?.warn('Optional test-process memory evidence unavailable; running the frozen test command');
  }
  if (config.requiredTestMemory)
    requireMemoryImprovement(config.requiredTestMemory, memory?.evidence);
  await config.assertTestMemoryCurrent?.();
  let result: { stdout: string; stderr: string; exitCode: number };
  try {
    result = await runValidationCommand(
      containerManager,
      config.executionTarget,
      config.containerId,
      wrapValidationExecCommand(
        memory?.command ?? config.testCommand,
        config.extraExecEnv,
        config.nonSecretExecEnv,
      ),
      {
        cwd: testCwd,
        assertCurrent: config.assertDockerTestCurrent
          ? () => {
              config.assertDockerTestCurrent?.();
              config.assertTestMemoryOwnership?.();
            }
          : config.assertTestMemoryOwnership,
        ...(config.executionTarget === 'local' ? { superviseDockerTest: true } : {}),
        ...(config.requiredTestMemory ? { requireObservedExit: true } : {}),
        timeout: config.outerTestTimeout ?? config.testTimeout ?? 600_000,
        ...(config.extraExecEnv ? { env: config.extraExecEnv } : {}),
      },
    );
  } catch (err) {
    const duration = Date.now() - testStart;
    const partial = (err as { partialOutput?: string })?.partialOutput ?? '';
    const message = err instanceof Error ? err.message : String(err);
    const infrastructureFailure = classifyValidationInfrastructureFailure(
      'test',
      err,
      config.executionTarget,
    );
    if (infrastructureFailure) {
      log?.warn(
        { err, duration, infrastructureFailure },
        'test command did not complete because validation infrastructure failed',
      );
      return {
        status: 'skip',
        duration,
        stdout: validationInfrastructureOutput(err, partial),
        stderr: '',
        infrastructureFailure,
      };
    }

    const timedOut = /timed?\s*out|timeout/i.test(message);
    log?.warn({ err, duration }, timedOut ? 'tests timed out' : 'test execution failed');
    return {
      status: 'fail',
      duration,
      stdout: interruptedOutput(message, partial),
      stderr: '',
    };
  }

  const duration = Date.now() - testStart;
  const rawOutput = `${result.stdout}\n${result.stderr}`.trim();
  const commandInfrastructureFailure = classifyCommandResourceFailure(
    'test',
    result,
    config.executionTarget,
  );
  if (commandInfrastructureFailure) {
    const infrastructureFailure = commandInfrastructureFailure;
    log?.warn(
      { exitCode: result.exitCode, duration, infrastructureFailure },
      'tests could not complete because validation resources were exhausted',
    );
    return {
      status: 'skip',
      duration,
      stdout: boundOutput(`${infrastructureFailure.message}\n\n--- test output ---\n${rawOutput}`),
      stderr: '',
      infrastructureFailure,
      ...(infrastructureFailure.code === 'PROCESS_MEMORY_EXHAUSTED' &&
      memory?.actual(rawOutput, true)
        ? { memoryEvidence: memory.actual(rawOutput, true) }
        : {}),
    };
  }
  const status = result.exitCode === 0 ? ('pass' as const) : ('fail' as const);

  if (status === 'fail') {
    log?.warn({ exitCode: result.exitCode, duration }, 'tests failed');
  } else {
    log?.info({ duration }, 'tests passed');
  }

  return {
    status,
    duration,
    stdout: boundOutput(result.stdout),
    stderr: boundOutput(result.stderr),
    ...(memory?.actual(rawOutput, false)
      ? { memoryEvidence: memory.actual(rawOutput, false) }
      : {}),
  };
}

function isPossiblyKilled(exitCode: number, output: string): boolean {
  return exitCode === 137 || /(^|\n)Killed\s*$/.test(output.slice(-200));
}

function hasFatalMemorySignature(output: string): boolean {
  return (
    /RangeError:\s*Array buffer allocation failed/i.test(output) ||
    /FATAL ERROR:.*JavaScript heap out of memory/i.test(output) ||
    /memory allocation of \d+ bytes failed/i.test(output)
  );
}

function classifyCommandResourceFailure(
  phase: ValidationInfrastructureFailure['phase'],
  result: { stdout: string; stderr: string; exitCode: number },
  executionTarget: ValidationEngineConfig['executionTarget'],
): ValidationInfrastructureFailure | null {
  if (result.exitCode === 0) return null;

  const output = [result.stdout, result.stderr].filter(Boolean).join('\n');
  // Node terminates just the worker when it reaches its heap limit. This
  // diagnostic plus a real nonzero exit is not evidence of a cgroup OOM kill.
  const nodeWorkerHeapLimit = /(?:^|\n)[ \t]*Error \[ERR_WORKER_OUT_OF_MEMORY\]:/.test(
    stripVTControlCharacters(output),
  );
  if (nodeWorkerHeapLimit || hasFatalMemorySignature(output))
    return executionTarget === 'sandbox' && !nodeWorkerHeapLimit
      ? sandboxMemoryExhaustedFailure(phase)
      : {
          phase,
          code: 'PROCESS_MEMORY_EXHAUSTED',
          message: `${nodeWorkerHeapLimit ? 'A Node validation worker exceeded its JavaScript heap limit.' : 'Validation process exhausted its memory or JavaScript heap.'} Qualify runner/process memory before retrying; a V8 heap limit is not proof of a container OOM. Repository rework is not automatically indicated.`,
          retryable: false,
        };
  if (isPossiblyKilled(result.exitCode, output)) return killedProcessFailure(phase);
  // A test assertion and an incomplete test runner are different outcomes. Require
  // Vitest's unhandled pool-error diagnostic, not arbitrary mentions of a worker exit.
  const diagnostic = stripVTControlCharacters(output);
  if (
    phase === 'test' &&
    /Error:\s*\[vitest-pool\]: Worker (?:forks|threads) emitted error\./.test(diagnostic) &&
    /(?:Caused by: )?Error: Worker exited unexpectedly/.test(diagnostic)
  ) {
    return {
      phase,
      code: 'VALIDATION_RUNNER_CRASHED',
      message:
        'The Vitest worker exited without completing its tests. Preserve diagnostics and investigate the runner and test code before another execution; this does not establish OOM or authorize coding correction.',
      retryable: false,
    };
  }
  return null;
}

function killedProcessFailure(
  phase: ValidationInfrastructureFailure['phase'],
): ValidationInfrastructureFailure {
  return {
    phase,
    code: 'PROCESS_KILLED',
    message:
      'Validation was killed (exit 137 or "Killed"). Resource pressure is possible, but OOM evidence is unavailable; investigate the runner before retrying. Repository rework is not automatically indicated.',
    retryable: false,
  };
}

function sandboxMemoryExhaustedFailure(
  phase: ValidationInfrastructureFailure['phase'],
): ValidationInfrastructureFailure {
  return {
    phase,
    code: 'SANDBOX_MEMORY_EXHAUSTED',
    message:
      'Validation hit a fatal native allocation error under the Azure Sandbox memory ceiling. Retry only after changing the tool or execution target; repository rework is not indicated.',
    retryable: false,
  };
}

class ValidationCommandInfrastructureError extends Error {
  constructor(readonly failure: ValidationInfrastructureFailure) {
    super(failure.message);
    this.name = 'ValidationCommandInfrastructureError';
  }
}

function describeTargetNonDispatch(error: ExecNotDispatchedError): string {
  return `Sandbox target command was not dispatched (${error.nonDispatch.boundary}).`;
}

function validationInfrastructureOutput(error: unknown, partial = ''): string {
  if (error instanceof ExecNotDispatchedError) return describeTargetNonDispatch(error);
  const message = error instanceof Error ? error.message : String(error);
  return interruptedOutput(`Validation infrastructure failure: ${message}`, partial);
}

/** Interruption message plus the captured partial output, bounded while keeping both ends. */
function interruptedOutput(message: string, partial: string): string {
  if (!partial) return boundOutput(message);
  return boundOutput(`${message}\n\n--- partial output before interruption ---\n${partial}`);
}

function classifyValidationInfrastructureFailure(
  phase: ValidationInfrastructureFailure['phase'],
  error: unknown,
  executionTarget?: ValidationEngineConfig['executionTarget'],
): ValidationInfrastructureFailure | null {
  if (error instanceof ValidationCommandInfrastructureError) return error.failure;

  if (error instanceof ExecNotDispatchedError) {
    return {
      phase,
      code: error.code,
      statusCode: error.statusCode,
      message: describeTargetNonDispatch(error),
      retryable: error.nonDispatch.causeCode === 'AZURE_SANDBOX_TRANSIENT_FORBIDDEN',
      nonDispatch: error.nonDispatch,
    };
  }

  if (
    error instanceof AutopodError &&
    (error.code === 'EXEC_EXIT_UNVERIFIED' ||
      error.code === 'EXEC_INTERRUPTED' ||
      error.code === 'AZURE_SANDBOX_EXEC_INVALID_RESPONSE')
  ) {
    const command = (error as { command?: ValidationInfrastructureFailure['command'] }).command;
    return {
      phase,
      code: error.code,
      statusCode: error.statusCode,
      message: error.message,
      retryable: false,
      ...(error instanceof ExecInterruptedError && error.execution
        ? { execution: error.execution }
        : {}),
      ...(command && {
        command: { dispatch: command.dispatch, cause: safeValidationCause(error) },
      }),
    };
  }

  if (executionTarget === 'sandbox') {
    const message = error instanceof Error ? error.message : String(error);
    const partial = (error as { partialOutput?: string })?.partialOutput ?? '';
    if (hasFatalMemorySignature(`${message}\n${partial}`)) {
      return sandboxMemoryExhaustedFailure(phase);
    }
  }

  if (!(error instanceof AutopodError) || !error.code.startsWith('AZURE_SANDBOX_')) return null;
  // HTTP status alone cannot prove the target never started. Preserve the
  // typed pre-start case above; all unqualified execution rejections stay held.
  return {
    phase,
    code: 'EXEC_EXIT_UNVERIFIED',
    message: 'Sandbox command dispatch and exit were not verified.',
    retryable: false,
    command: { dispatch: 'unknown', cause: safeValidationCause(error) },
  };
}

/** Buffered Docker errors do not prove that the command stopped. Artifact
 * recovery cannot dispatch further checks or snapshot a possibly live writer.
 * Preserve structured termination evidence; otherwise fail closed as unknown.
 */
function classifyBufferedExecutionFailure(
  phase: ValidationInfrastructureFailure['phase'],
  error: unknown,
  config: ValidationEngineConfig,
): ValidationInfrastructureFailure | null {
  const known = classifyValidationInfrastructureFailure(phase, error, config.executionTarget);
  if (known || !config.artifactSource) return known;
  return {
    phase,
    code: 'EXEC_EXIT_UNVERIFIED',
    statusCode: 409,
    message: `Buffered artifact ${phase} execution failed without verified termination: ${error instanceof Error ? error.message : String(error)}`,
    retryable: false,
  };
}

// ── Required facts phase ───────────────────────────────────────────────────

type FactOperation = NonNullable<ValidationInfrastructureFailure['factOperation']>;

function factsArtifactObserverUnavailable(prerequisite: 'ownership guard' | 'Sandbox route') {
  return new ValidationCommandInfrastructureError({
    phase: 'facts',
    factOperation: 'artifact-hash',
    code: 'FACTS_ARTIFACT_OBSERVER_UNAVAILABLE',
    message: `Observed Facts artifact proof is enrolled but has no ${prerequisite}. No artifact probe or Fact command was started.`,
    retryable: false,
    command: { dispatch: 'not_attempted_proven' },
  });
}

function throwFactHelperInfrastructureFailure(
  factOperation: Exclude<FactOperation, 'command'>,
  error: unknown,
  config: ValidationEngineConfig,
): void {
  // Sandbox's buffered execution fence applies even without an artifact source.
  // Preserve the first failure here, before a later step can rethrow that same
  // error from the fence and make it look like the fact command was dispatched.
  if (!config.artifactSource && config.executionTarget !== 'sandbox') return;
  const failure = classifyBufferedExecutionFailure('facts', error, config);
  if (failure) throw new ValidationCommandInfrastructureError({ ...failure, factOperation });
}

async function runFactValidation(
  containerManager: ContainerManager,
  config: ValidationEngineConfig,
  log?: Logger,
  hostBrowserRunner?: HostBrowserRunner,
  observeArtifact?: (artifactPath: string) => Promise<SandboxFactsArtifactProof>,
): Promise<FactValidationResult> {
  const facts = config.contract?.requiredFacts ?? [];
  const factDeviationMap = new Map(
    (config.taskSummary?.factDeviations ?? []).map((d) => [d.factId, d] as const),
  );
  if (facts.length === 0) {
    log?.info('no required facts configured, skipping fact validation');
    return { status: 'skip', results: [] };
  }

  const cwd = config.buildWorkDir ? `/workspace/${config.buildWorkDir}` : '/workspace';
  const results: FactCheckResult[] = [];
  let hostBrowserFactDependenciesPrepared = false;

  for (const fact of facts) {
    config.artifactSource?.assertCurrent?.();
    await config.artifactSource?.verify();
    const requestedDeviation = factDeviationMap.get(fact.id);
    if (requestedDeviation) {
      if (requestedDeviation.decision === 'rejected') {
        // Rejected by human: fall through and enforce original fact deterministically.
      } else if (requestedDeviation.decision === 'approved_waive') {
        results.push({
          factId: fact.id,
          proves: fact.proves,
          kind: fact.kind,
          artifactPath: normalizeContractPath(fact.artifact.path),
          command: fact.command,
          passed: true,
          status: 'waived',
          reasoning: `Fact deviation approved by human as waive. Reason: ${requestedDeviation.reason}.`,
        });
        continue;
      } else if (
        requestedDeviation.decision === 'approved_replace' &&
        requestedDeviation.replacement
      ) {
        const replacement = requestedDeviation.replacement;
        const replacementPath = normalizeContractPath(replacement.artifactPath);
        const replacementExists = await artifactExistsInContainer(
          containerManager,
          config,
          replacementPath,
          log,
        );
        const replacementChanged = artifactChangeSatisfied(config.diff, replacementPath, 'update');
        // A fact is proof: an unobserved exit is infrastructure, never a synthetic failure.
        const replacementCmd = await containerManager
          .execInContainer(config.containerId, ['sh', '-c', replacement.command], {
            cwd,
            requireObservedExit: true,
          })
          .catch((error: unknown) => {
            const failure = classifyValidationInfrastructureFailure(
              'facts',
              error,
              config.executionTarget,
            );
            if (failure)
              throw new ValidationCommandInfrastructureError({
                ...failure,
                factOperation: 'command',
              });
            throw error;
          });
        const replacementInfrastructureFailure = classifyCommandResourceFailure(
          'facts',
          replacementCmd,
          config.executionTarget,
        );
        if (replacementInfrastructureFailure) {
          throw new ValidationCommandInfrastructureError({
            ...replacementInfrastructureFailure,
            factOperation: 'command',
          });
        }
        const replacementPass =
          replacementExists === true && replacementChanged && replacementCmd.exitCode === 0;
        results.push({
          factId: fact.id,
          proves: replacement.proves ?? fact.proves,
          kind: fact.kind,
          artifactPath: replacementPath,
          command: replacement.command,
          passed: replacementPass,
          status: replacementPass ? 'replaced' : 'fail',
          exitCode: replacementCmd.exitCode,
          reasoning: replacementPass
            ? `Fact deviation approved by human as replace. Replacement checks passed for ${replacementPath}.`
            : `Fact deviation approved as replace, but replacement checks failed for ${replacementPath}.`,
          stdout: replacementCmd.stdout.slice(0, 20_000),
          stderr: replacementCmd.stderr.slice(0, 20_000),
        });
        continue;
      }

      const requestedStatus = requestedDeviation.action === 'replace' ? 'replaced' : 'waived';
      const replacementDetail =
        requestedDeviation.action === 'replace' && requestedDeviation.replacement
          ? ` Requested replacement artifact "${requestedDeviation.replacement.artifactPath}" with command "${requestedDeviation.replacement.command}".`
          : '';
      results.push({
        factId: fact.id,
        proves: fact.proves,
        kind: fact.kind,
        artifactPath: normalizeContractPath(fact.artifact.path),
        command: fact.command,
        passed: false,
        status: 'pending_human',
        reasoning: `Fact deviation request is pending human decision. Requested action: ${requestedStatus}. Reason: ${requestedDeviation.reason}. Why impossible: ${requestedDeviation.whyImpossible}.${replacementDetail}`,
      });
      continue;
    }

    const artifactPath = normalizeContractPath(fact.artifact.path);
    const artifactChanged = artifactChangeSatisfied(
      config.diff,
      artifactPath,
      fact.artifact.change,
    );
    const macOsDesktopFact = isMacOsDesktopFact(fact.command, artifactPath);
    const hostBrowserFact =
      fact.kind === 'browser-test' && config.browserFactExecution !== 'container';
    const proof =
      !macOsDesktopFact && !hostBrowserFact
        ? await observeArtifact?.(fact.artifact.path)
        : undefined;
    const artifactExists = proof
      ? proof.kind === 'unavailable'
        ? null
        : proof.kind === 'present'
      : await artifactExistsInContainer(containerManager, config, artifactPath, log);
    const artifactHash = proof
      ? proof.kind === 'present'
        ? proof.hash
        : undefined
      : artifactExists
        ? await artifactHashInContainer(containerManager, config, artifactPath, log)
        : undefined;

    if (macOsDesktopFact) {
      results.push({
        factId: fact.id,
        proves: fact.proves,
        kind: fact.kind,
        artifactPath,
        command: fact.command,
        passed: false,
        status: 'pending_human',
        artifact: {
          path: artifactPath,
          change: fact.artifact.change,
          exists: artifactExists ?? false,
          changed: artifactChanged,
          ...(artifactHash ? { hash: artifactHash } : {}),
        },
        reasoning:
          'Fact requires macOS desktop Swift/Xcode validation, which is not executable in the Linux pod. The command was not attempted; verify it on a Mac or through human review.',
      });
      continue;
    }

    let commandResult: { stdout: string; stderr: string; exitCode: number } | null = null;
    let commandError: string | undefined;
    const commandStart = Date.now();
    try {
      if (hostBrowserFact) {
        commandResult = await runBrowserFactOnHost(
          fact.command,
          fact.id,
          config,
          hostBrowserRunner,
          log,
          !hostBrowserFactDependenciesPrepared,
        );
        hostBrowserFactDependenciesPrepared = true;
      } else {
        const factEnv = {
          ...(config.extraExecEnv ?? {}),
          ...(fact.kind === 'browser-test'
            ? {
                AUTOPOD_PREVIEW_URL: config.containerBaseUrl ?? config.previewUrl,
                AUTOPOD_CONTAINER_BASE_URL: config.containerBaseUrl ?? config.previewUrl,
              }
            : {}),
          AUTOPOD_FACT_EVIDENCE_DIR: `/workspace/.autopod/evidence/${fact.id}`,
          AUTOPOD_FACT_SCREENSHOT_PATH: `/workspace/.autopod/evidence/${fact.id}/screenshot.png`,
        };
        commandResult = await containerManager.execInContainer(
          config.containerId,
          wrapValidationExecCommand(fact.command, factEnv, config.nonSecretExecEnv),
          {
            cwd,
            timeout: config.testTimeout ?? 600_000,
            env: factEnv,
            // Record only the command's observed exit. An unobserved exit raises
            // EXEC_EXIT_UNVERIFIED (with the raw end status), classified below
            // as infrastructure instead of sending the agent to fix a passing check.
            requireObservedExit: true,
          },
        );
      }
    } catch (err) {
      const failure = classifyBufferedExecutionFailure('facts', err, config);
      if (failure)
        throw new ValidationCommandInfrastructureError({ ...failure, factOperation: 'command' });
      const partial = (err as { partialOutput?: string })?.partialOutput;
      commandError = err instanceof Error ? err.message : String(err);
      commandResult = {
        stdout: partial ?? '',
        stderr: commandError,
        exitCode: 124,
      };
    }
    const durationMs = Date.now() - commandStart;

    if (!hostBrowserFact) {
      const commandInfrastructureFailure = classifyCommandResourceFailure(
        'facts',
        commandResult,
        config.executionTarget,
      );
      if (commandInfrastructureFailure) {
        throw new ValidationCommandInfrastructureError({
          ...commandInfrastructureFailure,
          factOperation: 'command',
        });
      }
    }

    const commandPassed = commandResult.exitCode === 0;
    const attachments =
      hostBrowserFact && config.worktreePath
        ? await collectHostFactAttachments(config.worktreePath, fact.id, log)
        : await collectFactAttachments(containerManager, config, fact.id, log);
    const presenceSatisfied =
      fact.artifact.change === 'delete' ? artifactExists === false : artifactExists === true;
    const passed = presenceSatisfied && artifactChanged && commandPassed;
    const failedReasons = [
      proof?.kind === 'unavailable'
        ? `artifact ${artifactPath} proof is unavailable`
        : presenceSatisfied
          ? null
          : `artifact ${artifactPath} ${fact.artifact.change === 'delete' ? 'is still present or absence is unverified' : 'does not exist or presence is unverified'}`,
      artifactChanged
        ? null
        : `artifact ${artifactPath} does not satisfy ${fact.artifact.change} requirement`,
      commandPassed ? null : `command exited ${commandResult.exitCode}`,
    ].filter((reason): reason is string => reason !== null);
    const unavailableReason = detectUnavailableFactCommand(commandResult);
    const browserInfrastructureReason =
      fact.kind === 'browser-test' ? detectBrowserFactInfrastructureFailure(commandResult) : null;
    const pendingHumanReason = unavailableReason ?? browserInfrastructureReason;
    const factStatus = passed ? 'pass' : pendingHumanReason ? 'pending_human' : 'fail';
    const executionNote =
      !passed && fact.kind === 'browser-test'
        ? hostBrowserFact
          ? ` Browser-test fact executed on daemon host worktree (${config.worktreePath}), not inside the agent container.`
          : ' Browser-test fact executed in the selected validation container.'
        : '';
    const presenceDescription = proof?.kind === 'missing' ? 'is absent' : 'exists';
    const reasoning = passed
      ? `Fact ${fact.id} passed: ${artifactPath} ${presenceDescription}, satisfies ${fact.artifact.change}, and command exited 0.`
      : pendingHumanReason
        ? `Fact ${fact.id} needs human decision: ${pendingHumanReason}`
        : `Fact ${fact.id} failed: ${failedReasons.join('; ')}.${executionNote}${commandError ? ` ${commandError}` : ''}`;

    results.push({
      factId: fact.id,
      proves: fact.proves,
      kind: fact.kind,
      artifactPath,
      command: fact.command,
      passed,
      status: factStatus,
      exitCode: commandResult.exitCode,
      durationMs,
      ...(proof?.kind !== 'unavailable' && {
        artifact: {
          path: artifactPath,
          change: fact.artifact.change,
          exists: artifactExists ?? false,
          changed: artifactChanged,
          ...(artifactHash ? { hash: artifactHash } : {}),
        },
      }),
      attachments,
      reasoning,
      stdout: commandResult.stdout.slice(0, 20_000),
      stderr: commandResult.stderr.slice(0, 20_000),
    });
  }

  const status = results.some((r) => r.status === 'pending_human')
    ? ('pending_human' as const)
    : results.every((r) => r.passed)
      ? ('pass' as const)
      : ('fail' as const);
  log?.info(
    { status, passed: results.filter((r) => r.passed).length, total: results.length },
    'fact validation complete',
  );
  return { status, results };
}

function isMacOsDesktopFact(command: string, artifactPath: string): boolean {
  const targetsDesktop =
    artifactPath === 'packages/desktop' || artifactPath.startsWith('packages/desktop/');
  if (!targetsDesktop) return false;
  return (
    /(^|[;&|]\s*|\s)(?:xcrun\s+)?xcodebuild(?:\s|$)/i.test(command) ||
    /(^|[;&|]\s*|\s)swift\s+test(?:\s|$)/i.test(command)
  );
}

function detectUnavailableFactCommand(result: {
  stdout: string;
  stderr: string;
  exitCode: number;
}): string | null {
  if (result.exitCode !== 127) return null;

  const combined = `${result.stderr}\n${result.stdout}`;
  const shMatch = combined.match(/(?:^|\n)sh:\s*\d+:\s*([^\s:]+):\s*not found\b/i);
  const bashMatch = combined.match(
    /(?:^|\n)(?:bash|zsh):(?:\s*line\s*\d+:)?\s*([^\s:]+):\s*command not found\b/i,
  );
  const genericMatch = combined.match(/(?:^|\n)([A-Za-z0-9_.+/-]+):\s+(?:command\s+)?not found\b/i);
  const missingCommand = shMatch?.[1] ?? bashMatch?.[1] ?? genericMatch?.[1];

  if (!missingCommand) return null;

  return [
    `required fact command \`${missingCommand}\` is unavailable in the validation container`,
    '(exit 127). This is an environment/spec issue, not a code failure;',
    'install the toolchain, change the profile/template, or approve a waive/replace decision.',
  ].join(' ');
}

function detectBrowserFactInfrastructureFailure(result: {
  stdout: string;
  stderr: string;
  exitCode: number;
}): string | null {
  if (result.exitCode === 0) return null;

  const combined = `${result.stderr}\n${result.stdout}`;
  const normalized = combined.replace(/\s+/g, ' ').trim();
  const detail = normalized.length > 0 ? ` Diagnostic: ${normalized.slice(0, 700)}` : '';

  if (
    /Host Playwright is not available for browser-test fact execution/i.test(combined) ||
    /daemon was not wired with a host browser runner/i.test(combined)
  ) {
    return [
      'browser-test could not run in this validation environment because host Playwright is unavailable.',
      'This is an Autopod/browser infrastructure issue, not evidence that the app behavior failed.',
      'Refresh the validation browser environment or approve a waive/replace decision.',
      detail,
    ].join(' ');
  }

  if (/Host browser-test Playwright browser install failed/i.test(combined)) {
    return [
      'browser-test could not run in this validation environment because Playwright browser prewarm failed.',
      'This is an Autopod/browser-cache issue, not evidence that the app behavior failed.',
      'Refresh the validation browser cache or approve a waive/replace decision.',
      detail,
    ].join(' ');
  }

  if (
    /Executable doesn't exist at .*?(chromium|chrome|headless_shell)/i.test(combined) ||
    /chromium_headless_shell-\d+/i.test(combined) ||
    /Looks like Playwright(?: Test)? or Playwright was just installed or updated/i.test(combined) ||
    /Please run .*playwright install/i.test(combined) ||
    /browser (?:revision|build).*?(?:not found|missing|mismatch)/i.test(combined) ||
    /browser version mismatch/i.test(combined) ||
    /needs browser \d+.*only (?:have|has) \d+ installed/i.test(combined)
  ) {
    return [
      'browser-test could not run in this validation environment: Playwright browser executable is missing or mismatched.',
      'This usually means the project Playwright package expects a different cached browser build than Autopod has installed.',
      'Refresh the validation image/browser cache or approve a waive/replace decision.',
      detail,
    ].join(' ');
  }

  if (
    /Denied egress: .*?(cdn\.playwright\.dev|playwright\.download\.prss\.microsoft\.com)/i.test(
      combined,
    ) ||
    /firewall_denied/i.test(combined) ||
    /Download failed:.*?(cdn\.playwright\.dev|playwright\.download\.prss\.microsoft\.com)/i.test(
      combined,
    ) ||
    /playwright install.*?(cdn\.playwright\.dev|playwright\.download\.prss\.microsoft\.com)/i.test(
      combined,
    ) ||
    /Network access for downloads is restricted/i.test(combined)
  ) {
    return [
      'browser-test could not run in this validation environment because Playwright browser download was blocked.',
      'This is an Autopod egress/browser-cache issue, not evidence that the app behavior failed.',
      'Prewarm the required browser build in the validation image or approve a waive/replace decision.',
      detail,
    ].join(' ');
  }

  if (
    /ERR_CONNECTION_CLOSED/i.test(combined) &&
    /\b(page\.goto|browserType\.launch|chromium|playwright|CDP|DevTools protocol|Target page|browser has been closed)\b/i.test(
      combined,
    )
  ) {
    return [
      'browser-test could not run in this validation environment because the Playwright browser connection closed before assertions completed.',
      'This often indicates browser/CDP drift in the validation environment rather than an app assertion failure.',
      'Refresh the validation browser environment or approve a waive/replace decision.',
      detail,
    ].join(' ');
  }

  return null;
}

async function runBrowserFactOnHost(
  command: string,
  factId: string,
  config: ValidationEngineConfig,
  hostBrowserRunner: HostBrowserRunner | undefined,
  log?: Logger,
  prepareDependencies = true,
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  if (!hostBrowserRunner) {
    throw new Error(
      'Host Playwright is not available for browser-test fact execution: daemon was not wired with a host browser runner',
    );
  }
  const availability = await hostBrowserRunner.getAvailability();
  if (!availability.available) {
    const details = [
      availability.reason,
      availability.playwrightPackagePath
        ? `playwright=${availability.playwrightPackagePath}`
        : 'playwright=<not resolved>',
      availability.playwrightCwd ? `cwd=${availability.playwrightCwd}` : 'cwd=<not resolved>',
      availability.exitCode !== undefined ? `exit=${availability.exitCode}` : null,
      availability.stderr ? `stderr=${availability.stderr.slice(0, 500)}` : null,
      availability.cached ? 'cached=true' : 'cached=false',
    ].filter((detail): detail is string => detail !== null);
    throw new Error(
      `Host Playwright is not available for browser-test fact execution: ${details.join('; ')}`,
    );
  }
  if (!config.worktreePath) {
    throw new Error('Host worktree path is required for browser-test fact execution');
  }

  const evidenceDir = path.join(config.worktreePath, '.autopod', 'evidence', factId);
  await mkdir(evidenceDir, { recursive: true });

  const env = {
    ...process.env,
    ...(config.extraExecEnv ?? {}),
    AUTOPOD_PREVIEW_URL: config.previewUrl,
    AUTOPOD_CONTAINER_BASE_URL: config.containerBaseUrl ?? config.previewUrl,
    AUTOPOD_FACT_EVIDENCE_DIR: evidenceDir,
    AUTOPOD_FACT_SCREENSHOT_PATH: path.join(evidenceDir, 'screenshot.png'),
  };
  log?.info({ command, worktreePath: config.worktreePath }, 'running browser-test fact on host');
  try {
    if (prepareDependencies) {
      await ensureHostBrowserFactDependencies(
        config.worktreePath,
        command,
        config.testTimeout ?? 600_000,
        log,
      );
      await prewarmHostBrowserFactBrowsers(config.worktreePath, config.testTimeout ?? 600_000, log);
    }
    const result = await execFileAsync('sh', ['-c', command], {
      cwd: config.worktreePath,
      env,
      timeout: config.testTimeout ?? 600_000,
      maxBuffer: 20 * 1024 * 1024,
    });
    return {
      stdout: String(result.stdout),
      stderr: String(result.stderr),
      exitCode: 0,
    };
  } catch (err) {
    const execErr = err as NodeJS.ErrnoException & {
      stdout?: string;
      stderr?: string;
      code?: number | string;
      killed?: boolean;
    };
    const exitCode = typeof execErr.code === 'number' ? execErr.code : execErr.killed ? 124 : 1;
    return {
      stdout: execErr.stdout ?? '',
      stderr: execErr.stderr ?? (err instanceof Error ? err.message : String(err)),
      exitCode,
    };
  }
}

async function prewarmHostBrowserFactBrowsers(
  worktreePath: string,
  timeout: number,
  log?: Logger,
): Promise<void> {
  const playwrightBin = path.join(worktreePath, 'node_modules', '.bin', 'playwright');
  if (!(await pathExists(playwrightBin))) return;

  const fullCommand = `${shellQuote(playwrightBin)} install chromium`;
  log?.info(
    { worktreePath, command: fullCommand },
    'prewarming host browser-test Playwright browser cache',
  );

  try {
    await execFileAsync('sh', ['-c', fullCommand], {
      cwd: worktreePath,
      env: process.env,
      timeout,
      maxBuffer: 20 * 1024 * 1024,
    });
  } catch (err) {
    const execErr = err as NodeJS.ErrnoException & {
      stdout?: string;
      stderr?: string;
      code?: number | string;
    };
    const stdout = execErr.stdout ?? '';
    const stderr = execErr.stderr ?? '';
    const exitCode = typeof execErr.code === 'number' ? execErr.code : 1;
    const detail = formatCommandDiagnostic(stdout, stderr, 4_000);
    const enhanced = new Error(
      [
        `Host browser-test Playwright browser install failed (exit ${exitCode}) before running required fact command.`,
        `Install command: ${fullCommand}`,
        detail ? `\n${detail}` : null,
      ]
        .filter((part): part is string => part !== null)
        .join('\n'),
    ) as Error & { stdout?: string; stderr?: string; code?: number };
    enhanced.stdout = stdout;
    enhanced.stderr = [enhanced.message, stderr].filter(Boolean).join('\n\n');
    enhanced.code = exitCode;
    throw enhanced;
  }
}

async function ensureHostBrowserFactDependencies(
  worktreePath: string,
  command: string,
  timeout: number,
  log?: Logger,
): Promise<void> {
  if (!looksLikePackageManagedBrowserFact(command)) return;

  const packageJsonPath = path.join(worktreePath, 'package.json');
  const packageJson = await readPackageJsonManifest(packageJsonPath);
  if (!packageJson) return;

  const nodeModulesPath = path.join(worktreePath, 'node_modules');
  if (await pathExists(nodeModulesPath)) {
    const missingPackages = await missingDeclaredHostPackages(worktreePath, packageJson);
    if (missingPackages.length === 0) return;
    log?.info(
      { worktreePath, missingPackages: missingPackages.slice(0, 20) },
      'host browser-test dependencies are incomplete',
    );
  }

  const fullCommand = await resolveHostDependencyInstallCommand(worktreePath);

  log?.info(
    { worktreePath, command: fullCommand },
    'installing host dependencies before browser-test fact execution',
  );

  try {
    await execFileAsync('sh', ['-c', fullCommand], {
      cwd: worktreePath,
      env: process.env,
      timeout,
      maxBuffer: 20 * 1024 * 1024,
    });
  } catch (err) {
    const execErr = err as NodeJS.ErrnoException & {
      stdout?: string;
      stderr?: string;
      code?: number | string;
    };
    const stdout = execErr.stdout ?? '';
    const stderr = execErr.stderr ?? '';
    const exitCode = typeof execErr.code === 'number' ? execErr.code : 1;
    const detail = formatCommandDiagnostic(stdout, stderr, 4_000);
    const enhanced = new Error(
      [
        `Host browser-test dependency install failed (exit ${exitCode}) before running required fact command.`,
        `Install command: ${fullCommand}`,
        detail ? `\n${detail}` : null,
      ]
        .filter((part): part is string => part !== null)
        .join('\n'),
    ) as Error & { stdout?: string; stderr?: string; code?: number };
    enhanced.stdout = stdout;
    enhanced.stderr = stderr || enhanced.message;
    enhanced.code = exitCode;
    throw enhanced;
  }
}

function looksLikePackageManagedBrowserFact(command: string): boolean {
  return /\b(npm|npx|pnpm|yarn|playwright)\b/.test(command);
}

async function resolveHostDependencyInstallCommand(worktreePath: string): Promise<string> {
  if (
    (await pathExists(path.join(worktreePath, 'package-lock.json'))) ||
    (await pathExists(path.join(worktreePath, 'npm-shrinkwrap.json')))
  ) {
    return 'npm ci --include=dev';
  }
  if (await pathExists(path.join(worktreePath, 'pnpm-lock.yaml'))) {
    return 'npx pnpm install --frozen-lockfile --prod=false';
  }
  if (await pathExists(path.join(worktreePath, 'yarn.lock'))) {
    return 'corepack yarn install --immutable';
  }
  return 'npm install --include=dev --package-lock=false';
}

async function readPackageJsonManifest(
  packageJsonPath: string,
): Promise<PackageJsonManifest | null> {
  try {
    const text = await readFile(packageJsonPath, 'utf8');
    const parsed: unknown = JSON.parse(text);
    if (!isRecord(parsed)) return {};
    return {
      scripts: readStringRecordField(parsed, 'scripts'),
      dependencies: readStringRecordField(parsed, 'dependencies'),
      devDependencies: readStringRecordField(parsed, 'devDependencies'),
    };
  } catch {
    return null;
  }
}

function readStringRecordField(
  record: Record<string, unknown>,
  field: string,
): Record<string, string> | undefined {
  const value = record[field];
  if (!isRecord(value)) return undefined;
  const entries = Object.entries(value).filter((entry): entry is [string, string] => {
    const [, version] = entry;
    return typeof version === 'string';
  });
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function missingDeclaredHostPackages(
  worktreePath: string,
  packageJson: PackageJsonManifest,
): Promise<string[]> {
  const packageNames = new Set([
    ...Object.keys(packageJson.dependencies ?? {}),
    ...Object.keys(packageJson.devDependencies ?? {}),
  ]);
  const missing: string[] = [];
  for (const packageName of packageNames) {
    if (!(await hostPackageExists(worktreePath, packageName))) {
      missing.push(packageName);
    }
  }
  return missing;
}

async function hostPackageExists(worktreePath: string, packageName: string): Promise<boolean> {
  const packagePath = packageNameToNodeModulesPath(packageName);
  if (!packagePath) return false;
  return pathExists(path.join(worktreePath, 'node_modules', ...packagePath, 'package.json'));
}

function packageNameToNodeModulesPath(packageName: string): string[] | null {
  if (/^@[a-z0-9._~-]+\/[a-z0-9._~-]+$/i.test(packageName)) {
    return packageName.split('/');
  }
  if (/^[a-z0-9._~-]+$/i.test(packageName)) {
    return [packageName];
  }
  return null;
}

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

function formatCommandDiagnostic(stdout: string, stderr: string, limit: number): string {
  const trimmedStdout = stdout.trim();
  const trimmedStderr = stderr.trim();
  if (trimmedStdout && trimmedStderr) {
    return [`stderr:\n${trimmedStderr}`, `stdout:\n${trimmedStdout}`].join('\n\n').slice(0, limit);
  }
  return (trimmedStderr || trimmedStdout).slice(0, limit);
}

async function artifactExistsInContainer(
  containerManager: ContainerManager,
  config: ValidationEngineConfig,
  artifactPath: string,
  log?: Logger,
): Promise<boolean | null> {
  try {
    const result = await containerManager.execInContainer(
      config.containerId,
      ['sh', '-c', `test -e ${shellQuote(`/workspace/${artifactPath}`)}`],
      { cwd: '/workspace', timeout: 10_000 },
    );
    return result.exitCode === 0 ? true : result.exitCode === 1 ? false : null;
  } catch (err) {
    throwFactHelperInfrastructureFailure('artifact-stat', err, config);
    log?.warn({ err, artifactPath }, 'required fact artifact existence check failed');
    return null;
  }
}

async function collectFactAttachments(
  containerManager: ContainerManager,
  config: ValidationEngineConfig,
  factId: string,
  log?: Logger,
): Promise<FactCheckResult['attachments']> {
  try {
    const evidenceDir = `.autopod/evidence/${factId}`;
    const result = await containerManager.execInContainer(
      config.containerId,
      [
        'sh',
        '-c',
        `if [ -d ${shellQuote(`/workspace/${evidenceDir}`)} ]; then find ${shellQuote(`/workspace/${evidenceDir}`)} -type f | sed 's#^/workspace/##' | head -100; fi`,
      ],
      { cwd: '/workspace', timeout: 10_000 },
    );
    if (result.exitCode !== 0) return [];
    return result.stdout
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .map((path) => ({ kind: attachmentKindForPath(path), path }));
  } catch (err) {
    throwFactHelperInfrastructureFailure('attachments', err, config);
    log?.warn({ err, factId }, 'required fact attachment collection failed');
    return [];
  }
}

async function collectHostFactAttachments(
  worktreePath: string,
  factId: string,
  log?: Logger,
): Promise<FactCheckResult['attachments']> {
  const evidenceDir = path.join(worktreePath, '.autopod', 'evidence', factId);
  const root = path.resolve(worktreePath);
  const attachments: NonNullable<FactCheckResult['attachments']> = [];

  async function walk(dir: string): Promise<void> {
    let entries: Dirent[];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath);
        continue;
      }
      if (!entry.isFile()) continue;

      const rel = path.relative(root, fullPath);
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) continue;
      attachments.push({ kind: attachmentKindForPath(rel), path: rel });
      if (attachments.length >= 100) return;
    }
  }

  try {
    await walk(evidenceDir);
  } catch (err) {
    log?.warn({ err, factId }, 'required fact host attachment collection failed');
  }

  return attachments;
}

function attachmentKindForPath(
  path: string,
): NonNullable<FactCheckResult['attachments']>[number]['kind'] {
  const lower = path.toLowerCase();
  if (
    lower.endsWith('.png') ||
    lower.endsWith('.jpg') ||
    lower.endsWith('.jpeg') ||
    lower.endsWith('.webp')
  ) {
    return 'screenshot';
  }
  if (lower.endsWith('.zip')) return 'trace';
  if (lower.endsWith('.webm') || lower.endsWith('.mp4')) return 'video';
  if (lower.endsWith('.xml') || lower.endsWith('.json') || lower.endsWith('.html')) return 'report';
  if (lower.endsWith('.log') || lower.endsWith('.txt')) return 'log';
  return 'artifact';
}

async function artifactHashInContainer(
  containerManager: ContainerManager,
  config: ValidationEngineConfig,
  artifactPath: string,
  log?: Logger,
): Promise<string | undefined> {
  try {
    const quoted = shellQuote(`/workspace/${artifactPath}`);
    const result = await containerManager.execInContainer(
      config.containerId,
      [
        'sh',
        '-c',
        `if command -v sha256sum >/dev/null 2>&1; then sha256sum ${quoted} | awk '{print $1}'; elif command -v shasum >/dev/null 2>&1; then shasum -a 256 ${quoted} | awk '{print $1}'; fi`,
      ],
      { cwd: '/workspace', timeout: 10_000 },
    );
    const hash = result.stdout.trim().split(/\s+/)[0];
    return result.exitCode === 0 && hash ? hash : undefined;
  } catch (err) {
    throwFactHelperInfrastructureFailure('artifact-hash', err, config);
    log?.warn({ err, artifactPath }, 'required fact artifact hash check failed');
    return undefined;
  }
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

export function artifactChangeSatisfied(
  diff: string,
  path: string,
  change: FactArtifactChange,
): boolean {
  if (change === 'touch') return true;
  const normalized = normalizeContractPath(path);
  const entries = parseDiffEntries(diff).filter(
    (entry) => entry.path === normalized || entry.path.startsWith(`${normalized}/`),
  );
  if (change === 'create') return entries.some((entry) => entry.created);
  if (change === 'delete') return entries.some((entry) => entry.deleted);
  // create-or-update: the path must change relative to base whether or not it
  // existed there, but a deletion does not count as creating or updating it.
  if (change === 'upsert') return entries.some((entry) => !entry.deleted);
  return entries.length > 0;
}

function parseDiffEntries(
  diff: string,
): Array<{ path: string; created: boolean; deleted: boolean }> {
  const entries: Array<{ path: string; created: boolean; deleted: boolean }> = [];
  let current: { path: string; created: boolean; deleted: boolean } | null = null;
  for (const line of diff.split('\n')) {
    const match = /^diff --git a\/(.+) b\/(.+)$/.exec(line);
    if (match) {
      current = {
        path: normalizeContractPath(match[2] ?? match[1] ?? ''),
        created: false,
        deleted: false,
      };
      entries.push(current);
      continue;
    }
    if (!current) continue;
    if (line.startsWith('deleted file mode ') || line === '+++ /dev/null') current.deleted = true;
    if (line === 'new file mode' || line.startsWith('new file mode ') || line === '--- /dev/null') {
      current.created = true;
    }
  }
  return entries;
}

// ── Lint phase ──────────────────────────────────────────────────────────────

async function runLint(
  containerManager: ContainerManager,
  config: ValidationEngineConfig,
  log?: Logger,
) {
  if (!config.lintCommand) {
    log?.info('no lint command configured, skipping lint');
    return { status: 'skip' as const, output: '', duration: 0 };
  }

  const lintStart = Date.now();
  log?.info({ lintCommand: config.lintCommand }, 'running lint');

  const cwd = config.buildWorkDir ? `/workspace/${config.buildWorkDir}` : '/workspace';
  let result: { stdout: string; stderr: string; exitCode: number };
  try {
    result = await containerManager.execInContainer(
      config.containerId,
      wrapValidationExecCommand(config.lintCommand, config.extraExecEnv, config.nonSecretExecEnv),
      {
        cwd,
        timeout: config.lintTimeout ?? 120_000,
        ...(config.extraExecEnv ? { env: config.extraExecEnv } : {}),
      },
    );
  } catch (err) {
    const duration = Date.now() - lintStart;
    const partial = (err as { partialOutput?: string })?.partialOutput ?? '';
    const message = err instanceof Error ? err.message : String(err);
    const infrastructureFailure = classifyBufferedExecutionFailure('lint', err, config);
    if (infrastructureFailure) {
      log?.warn(
        { err, duration, infrastructureFailure },
        'lint command could not run because validation infrastructure failed',
      );
      return {
        status: 'skip' as const,
        output: validationInfrastructureOutput(err, partial),
        duration,
        infrastructureFailure,
      };
    }
    const timedOut = /timed?\s*out|timeout/i.test(message);
    log?.warn({ err, duration }, timedOut ? 'lint timed out' : 'lint execution failed');
    return {
      status: 'fail' as const,
      output: interruptedOutput(message, partial),
      duration,
    };
  }

  const duration = Date.now() - lintStart;
  const combined = [result.stdout, result.stderr].filter(Boolean).join('\n');
  const infrastructureFailure = classifyCommandResourceFailure(
    'lint',
    result,
    config.executionTarget,
  );
  if (infrastructureFailure) {
    log?.warn(
      { exitCode: result.exitCode, duration, infrastructureFailure },
      'lint could not complete because validation resources were exhausted',
    );
    return {
      status: 'skip' as const,
      output: boundOutput(`${infrastructureFailure.message}\n\n--- lint output ---\n${combined}`),
      duration,
      infrastructureFailure,
    };
  }

  const status = result.exitCode === 0 ? ('pass' as const) : ('fail' as const);

  if (status === 'fail') {
    log?.warn({ exitCode: result.exitCode, duration }, 'lint failed');
  } else {
    log?.info({ duration }, 'lint passed');
  }

  return { status, output: boundOutput(combined), duration };
}

// ── Dependency audit phase ──────────────────────────────────────────────────

async function runDependencyAudit(
  containerManager: ContainerManager,
  config: ValidationEngineConfig,
  failOn: NonNullable<ValidationResult['dependencyAudit']>['failOn'],
): Promise<{
  result: NonNullable<ValidationResult['dependencyAudit']>;
  infrastructureFailure?: ValidationInfrastructureFailure;
}> {
  const incomplete = incompleteDependencyAudit(failOn);
  try {
    const execution = await containerManager.execInContainer(
      config.containerId,
      wrapValidationExecCommand(
        'npm audit --json --audit-level=low',
        config.extraExecEnv,
        config.nonSecretExecEnv,
      ),
      {
        cwd: config.buildWorkDir ? `/workspace/${config.buildWorkDir}` : '/workspace',
        timeout: 30_000,
        maxOutputBytes: npmAuditOutputLimit,
        requireObservedExit: true,
        ...(config.executionTarget === 'local' ? { superviseDockerTest: true } : {}),
        ...(config.extraExecEnv ? { env: config.extraExecEnv } : {}),
      },
    );
    if (!isObservedExitCode(execution.exitCode)) throw new ExecInterruptedError();
    return { result: parseNpmDependencyAudit(execution, failOn) };
  } catch (error) {
    if (
      error instanceof ExecInterruptedError &&
      error.execution?.cause === 'timeout' &&
      error.execution.cleanup === 'confirmed' &&
      isObservedExitCode(error.execution.observedExitCode)
    )
      return { result: incomplete };

    const failure = classifyBufferedExecutionFailure('dependency-audit', error, config);
    return {
      result: incomplete,
      infrastructureFailure: {
        phase: 'dependency-audit',
        code: 'EXEC_EXIT_UNVERIFIED',
        retryable: false,
        ...failure,
        message: 'npm audit could not establish a verified execution outcome.',
      },
    };
  }
}

// ── SAST phase ──────────────────────────────────────────────────────────────

async function runSast(
  containerManager: ContainerManager,
  config: ValidationEngineConfig,
  log?: Logger,
) {
  if (!config.sastCommand) {
    log?.info('no SAST command configured, skipping SAST');
    return { status: 'skip' as const, output: '', duration: 0 };
  }

  const sastStart = Date.now();
  log?.info({ sastCommand: config.sastCommand }, 'running SAST');

  const cwd = config.buildWorkDir ? `/workspace/${config.buildWorkDir}` : '/workspace';
  let result: { stdout: string; stderr: string; exitCode: number };
  try {
    result = await containerManager.execInContainer(
      config.containerId,
      wrapValidationExecCommand(config.sastCommand, config.extraExecEnv, config.nonSecretExecEnv),
      {
        cwd,
        timeout: config.sastTimeout ?? 300_000,
        ...(config.extraExecEnv ? { env: config.extraExecEnv } : {}),
      },
    );
  } catch (err) {
    const duration = Date.now() - sastStart;
    const partial = (err as { partialOutput?: string })?.partialOutput ?? '';
    const message = err instanceof Error ? err.message : String(err);
    const infrastructureFailure = classifyBufferedExecutionFailure('sast', err, config);
    if (infrastructureFailure) {
      log?.warn(
        { err, duration, infrastructureFailure },
        'SAST command could not run because validation infrastructure failed',
      );
      return {
        status: 'skip' as const,
        output: validationInfrastructureOutput(err, partial),
        duration,
        infrastructureFailure,
      };
    }
    const timedOut = /timed?\s*out|timeout/i.test(message);
    log?.warn({ err, duration }, timedOut ? 'SAST timed out' : 'SAST execution failed');
    return {
      status: 'fail' as const,
      output: interruptedOutput(message, partial),
      duration,
    };
  }

  const duration = Date.now() - sastStart;
  const combined = [result.stdout, result.stderr].filter(Boolean).join('\n');
  const infrastructureFailure = classifyCommandResourceFailure(
    'sast',
    result,
    config.executionTarget,
  );
  if (infrastructureFailure) {
    log?.warn(
      { exitCode: result.exitCode, duration, infrastructureFailure },
      'SAST could not complete because validation resources were exhausted',
    );
    return {
      status: 'skip' as const,
      output: boundOutput(`${infrastructureFailure.message}\n\n--- SAST output ---\n${combined}`),
      duration,
      infrastructureFailure,
    };
  }

  const status = result.exitCode === 0 ? ('pass' as const) : ('fail' as const);

  if (status === 'fail') {
    log?.warn({ exitCode: result.exitCode, duration }, 'SAST failed');
  } else {
    log?.info({ duration }, 'SAST passed');
  }

  return { status, output: boundOutput(combined), duration };
}

// ── Health check phase ──────────────────────────────────────────────────────

interface HealthProbeResult extends InfrastructureAwareResult {
  responseCode: number | null;
  responseBody?: string;
  error?: string;
}

async function probeHealthEndpoint(
  containerManager: ContainerManager,
  config: ValidationEngineConfig,
  timeoutMs: number,
): Promise<HealthProbeResult> {
  const url = getHealthCheckUrl(config);
  if (config.webProbeMode === 'container') {
    return probeHealthEndpointInContainer(containerManager, config.containerId, url, timeoutMs);
  }

  try {
    const response = await fetch(url, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    const rawBody = isHealthyStatus(response.status) ? await response.text().catch(() => '') : '';
    return {
      responseCode: response.status,
      responseBody: rawBody.slice(0, 2_000) || undefined,
    };
  } catch (err) {
    return { responseCode: null, error: err instanceof Error ? err.message : String(err) };
  }
}

async function probeHealthEndpointInContainer(
  containerManager: ContainerManager,
  containerId: string,
  url: string,
  timeoutMs: number,
): Promise<HealthProbeResult> {
  const curlTimeoutSeconds = Math.max(1, Math.ceil(timeoutMs / 1_000));
  const bodyPath = `/tmp/autopod-health-body-${Date.now()}-${Math.random()
    .toString(36)
    .slice(2, 8)}`;
  const statusPath = `${bodyPath}.status`;
  const errorPath = `${bodyPath}.error`;
  const script = [
    `body=${shellQuote(bodyPath)}`,
    `status=${shellQuote(statusPath)}`,
    `err=${shellQuote(errorPath)}`,
    `curl -sS -L -m ${curlTimeoutSeconds} -o "$body" -w '%{http_code}' ${shellQuote(
      url,
    )} > "$status" 2> "$err"`,
    'rc=$?',
    "printf '__AUTOPOD_STATUS__'",
    'cat "$status" 2>/dev/null || printf 000',
    "printf '\\n__AUTOPOD_BODY__\\n'",
    'head -c 2000 "$body" 2>/dev/null || true',
    "printf '\\n__AUTOPOD_ERROR__\\n'",
    'head -c 1000 "$err" 2>/dev/null || true',
    'rm -f "$body" "$status" "$err"',
    'exit "$rc"',
  ].join('\n');

  try {
    const result = await containerManager.execInContainer(containerId, ['sh', '-c', script], {
      cwd: '/workspace',
      timeout: timeoutMs + 2_000,
    });
    const statusMatch = result.stdout.match(/__AUTOPOD_STATUS__(\d{3})/);
    const rawStatus = statusMatch?.[1] ?? null;
    const responseCode = rawStatus && rawStatus !== '000' ? Number(rawStatus) : null;
    const responseBody = extractMarkerSection(
      result.stdout,
      '__AUTOPOD_BODY__',
      '__AUTOPOD_ERROR__',
    );
    const curlError = extractMarkerSection(result.stdout, '__AUTOPOD_ERROR__');
    const error = [curlError, result.stderr].filter(Boolean).join('\n').trim() || undefined;

    return {
      responseCode,
      responseBody: isHealthyStatus(responseCode)
        ? responseBody.slice(0, 2_000) || undefined
        : undefined,
      error: result.exitCode === 0 ? undefined : error,
    };
  } catch (err) {
    const infrastructureFailure = classifyValidationInfrastructureFailure('health', err);
    return {
      responseCode: null,
      error: err instanceof Error ? err.message : String(err),
      ...(infrastructureFailure && { infrastructureFailure }),
    };
  }
}

function extractMarkerSection(stdout: string, startMarker: string, endMarker?: string): string {
  const start = stdout.indexOf(startMarker);
  if (start === -1) return '';
  const contentStart = start + startMarker.length;
  const end = endMarker ? stdout.indexOf(endMarker, contentStart) : -1;
  return stdout.slice(contentStart, end === -1 ? undefined : end).trim();
}

/** @internal Exported for testing. */
export async function runHealthCheck(
  containerManager: ContainerManager,
  config: ValidationEngineConfig,
  log?: Logger,
) {
  if (!config.startCommand) {
    log?.info('no start command configured, skipping health check');
    return {
      status: 'pass' as const,
      url: getHealthCheckUrl(config),
      responseCode: null,
      duration: 0,
    };
  }

  const healthStart = Date.now();
  const url = getHealthCheckUrl(config);
  const timeoutMs = config.healthTimeout * 1_000;

  log?.info(
    { startCommand: config.startCommand, url, timeoutMs, probeMode: config.webProbeMode ?? 'host' },
    'starting app for health check',
  );

  // Start the app under the supervisor (never-give-up restarter) so crashes
  // during the health-poll window and later browser checks are recovered
  // automatically. The supervisor writes to /tmp/autopod-start.log (same path
  // the old fire-and-forget used), so all existing log-tailing code is unaffected.
  const startLogPath = '/tmp/autopod-start.log';
  const startCwd = config.buildWorkDir ? `/workspace/${config.buildWorkDir}` : '/workspace';
  containerManager
    .execInContainer(
      config.containerId,
      config.nonSecretExecEnv === undefined
        ? ['sh', '-c', buildSupervisorCommand(config.startCommand)]
        : wrapValidationExecCommand(
            buildSupervisorCommand(config.startCommand),
            config.extraExecEnv,
            config.nonSecretExecEnv,
          ),
      {
        cwd: startCwd,
        ...(config.extraExecEnv ? { env: config.extraExecEnv } : {}),
      },
    )
    .catch((err) => {
      log?.warn(
        { err },
        'supervisor start command errored (may be expected for long-running processes)',
      );
    });

  // Poll for health — accept any 2xx response (200, 201, 204, etc.)
  const pollIntervalMs = 2_000;
  let lastResponseCode: number | null = null;

  while (Date.now() - healthStart < timeoutMs) {
    const probe = await probeHealthEndpoint(containerManager, config, 5_000);
    lastResponseCode = probe.responseCode;

    if (probe.infrastructureFailure) {
      const duration = Date.now() - healthStart;
      log?.warn(
        { infrastructureFailure: probe.infrastructureFailure, duration },
        'health probe could not run because validation infrastructure failed',
      );
      return {
        status: 'skip' as const,
        url,
        responseCode: null,
        duration,
        infrastructureFailure: probe.infrastructureFailure,
      };
    }

    if (isHealthyStatus(probe.responseCode)) {
      const duration = Date.now() - healthStart;
      log?.info({ url, status: probe.responseCode, duration }, 'health check passed');
      return {
        status: 'pass' as const,
        url,
        responseCode: probe.responseCode,
        duration,
        responseBody: probe.responseBody,
      };
    }

    if (probe.responseCode !== null) {
      log?.debug({ url, status: probe.responseCode }, 'health check got non-2xx, retrying');
    } else {
      log?.debug({ url, error: probe.error }, 'health check probe failed, retrying');
    }

    // Wait before next poll, but don't overshoot the timeout
    const remaining = timeoutMs - (Date.now() - healthStart);
    if (remaining > 0) {
      await sleep(Math.min(pollIntervalMs, remaining));
    }
  }

  const duration = Date.now() - healthStart;
  log?.warn({ url, lastResponseCode, duration }, 'health check timed out');

  // Collect startup output to help diagnose why the server didn't come up
  const startOutput = await containerManager
    .readFile(config.containerId, startLogPath)
    .catch(() => '');

  if (startOutput) {
    log?.warn(
      { startOutput: startOutput.slice(0, 500) },
      'start command output on health check failure',
    );
  }

  return {
    status: 'fail' as const,
    url,
    responseCode: lastResponseCode,
    duration,
    startOutput: startOutput.slice(0, 5_000) || undefined,
  };
}

// ── Page validation phase ───────────────────────────────────────────────────

function pageRunnerTimeout(config: ValidationEngineConfig): number {
  // The script can retry each navigation once, with a 2s render wait per
  // attempt and a 3s delay before retry. Allow browser startup and teardown.
  const navigation = config.navigationTimeout ?? 60_000;
  return 15_000 + config.smokePages.length * (2 * (navigation + 2_000) + 3_000);
}

function requirePageResults(
  result: { stdout: string; exitCode: number },
  plan: ValidationEngineConfig['smokePages'],
): PageResult[] {
  const pages = parsePageResults(result.stdout, plan);
  if (result.exitCode !== 0 || pages.length !== plan.length) {
    throw new ValidationCommandInfrastructureError({
      phase: 'pages',
      code: 'PAGE_RESULTS_INCOMPLETE',
      message:
        result.exitCode !== 0
          ? `Page runner exited with code ${result.exitCode}. Page checks could not be verified.`
          : `Page runner did not return a complete report for all ${plan.length} configured pages.`,
      retryable: true,
    });
  }
  return pages;
}

async function runPageValidation(
  containerManager: ContainerManager,
  config: ValidationEngineConfig,
  log?: Logger,
  hostBrowserRunner?: HostBrowserRunner,
): Promise<PageResult[]> {
  log?.info({ pageCount: config.smokePages.length }, 'running page validation');

  // Try host-side execution first — external resources (CDN, fonts, client APIs)
  // are reachable from the host but may be blocked inside network-restricted containers.
  if (
    config.webProbeMode !== 'container' &&
    hostBrowserRunner &&
    (await hostBrowserRunner.isAvailable())
  ) {
    const hostResult = await runPageValidationOnHost(hostBrowserRunner, config, log);
    if (hostResult) return hostResult;
    log?.info('host-side page validation returned null, falling back to container');
  }

  return runPageValidationInContainer(containerManager, config, log);
}

async function runPageValidationOnHost(
  hostBrowserRunner: HostBrowserRunner,
  config: ValidationEngineConfig,
  log?: Logger,
): Promise<PageResult[] | null> {
  const screenshotDir = hostBrowserRunner.screenshotDir(config.podId);

  const script = generateValidationScript({
    baseUrl: config.previewUrl,
    pages: config.smokePages,
    screenshotDir,
    navigationTimeout: config.navigationTimeout ?? 60_000,
    maxConsoleErrors: 50,
  });

  try {
    const result = await hostBrowserRunner.runScript(script, {
      timeout: pageRunnerTimeout(config),
      podId: config.podId,
    });

    const pages = requirePageResults(result, config.smokePages);

    log?.info(
      {
        mode: 'host',
        pageCount: pages.length,
        passCount: pages.filter((p) => p.status === 'pass').length,
      },
      'page validation complete (host-side)',
    );
    return pages;
  } catch (err) {
    if (err instanceof ValidationCommandInfrastructureError) throw err;
    log?.warn({ err }, 'host-side page validation failed, will fall back to container');
    return null;
  }
}

async function runPageValidationInContainer(
  containerManager: ContainerManager,
  config: ValidationEngineConfig,
  log?: Logger,
): Promise<PageResult[]> {
  const script = generateValidationScript({
    baseUrl: config.containerBaseUrl ?? config.previewUrl,
    pages: config.smokePages,
    screenshotDir: '/workspace/.autopod/screenshots',
    navigationTimeout: config.navigationTimeout ?? 60_000,
    maxConsoleErrors: 50,
  });

  // Write the script to the container
  const scriptPath = '/tmp/autopod-page-validation.mjs';
  try {
    await containerManager.writeFile(config.containerId, scriptPath, script);
  } catch (err) {
    if (classifyValidationInfrastructureFailure('pages', err)) throw err;
    log?.warn({ err }, 'failed to write validation script to container');
    return [makeSyntheticFailure('/', `Failed to write validation script: ${err}`)];
  }

  // Execute the script inside the container
  try {
    const result = await containerManager.execInContainer(
      config.containerId,
      ['sh', '-c', `NODE_PATH=\${NODE_PATH:-$(npm root -g)} node ${scriptPath}`],
      { cwd: '/workspace', timeout: pageRunnerTimeout(config) },
    );

    const pages = requirePageResults(result, config.smokePages);

    log?.info(
      { pageCount: pages.length, passCount: pages.filter((p) => p.status === 'pass').length },
      'page validation complete',
    );
    return pages;
  } catch (err) {
    if (classifyValidationInfrastructureFailure('pages', err)) throw err;
    log?.warn({ err }, 'page validation exec failed');
    return [makeSyntheticFailure('/', `Exec failed: ${err}`)];
  }
}

function makeSyntheticFailure(path: string, error: string): PageResult {
  return {
    path,
    status: 'fail',
    screenshotPath: '',
    consoleErrors: [error],
    assertions: [],
    loadTime: 0,
  };
}

/** @internal Exported for testing. Strip markdown code fences from LLM output. */
export function stripMarkdownFences(text: string): string {
  return text
    .replace(/^```(?:\w+)?\s*\n?/m, '')
    .replace(/\n?\s*```\s*$/m, '')
    .trim();
}

// ── AI Task Review phase ────────────────────────────────────────────────────

/**
 * Builds the review prompt with all available context.
 * Extracted so it can be reused across tiers.
 */
export function buildReviewPrompt(
  config: ValidationEngineConfig,
  reviewContext?: ReviewContext,
): string {
  const contract = config.contract;
  const externalReviewIds = new Set(
    contract?.externalChecks?.flatMap((check) =>
      check.humanReviewId ? [check.humanReviewId] : [],
    ),
  );
  const pendingExternalReview =
    contract?.humanReview.filter((item) => externalReviewIds.has(item.id)) ?? [];
  const diffReviewCriteria =
    contract?.humanReview
      .filter((item) => !externalReviewIds.has(item.id))
      .map(
        (item) =>
          `[human_review:${item.id}] covers ${item.covers.join(', ')} — ${item.criterion} Reason: ${item.reason}`,
      ) ?? [];
  const hasRequirements = diffReviewCriteria.length > 0;

  const noneSection =
    diffReviewCriteria.length > 0
      ? `\n## REQUIREMENTS — DIFF VERIFICATION REQUIRED\nThe following requirements cannot be reduced to the deterministic fact commands alone. YOU ARE THE ONLY CHECK. Examine the diff carefully and assess each one:\n${diffReviewCriteria.map((criterion, i) => `${i + 1}. ${criterion}`).join('\n')}\n\nFor each requirement above include it in "requirementsCheck" with:\n- met=true  — diff clearly implements this\n- met=false — implementation is absent or clearly wrong\n\nBenefit of the doubt: if the diff is ambiguous or you can't confirm, default to met=true. Only fail when you have clear evidence of absence or incorrectness.\n`
      : '';

  const contractSection = contract
    ? `\n## EXECUTABLE CONTRACT\n\nTitle: ${contract.title}\n\nScenarios:\n${contract.scenarios
        .map(
          (scenario) =>
            `- ${scenario.id}\n  Given: ${scenario.given.join(' / ')}\n  When: ${scenario.when.join(' / ')}\n  Then: ${scenario.then.join(' / ')}`,
        )
        .join('\n')}\n\nRequired facts already executed by the validator:\n${
        contract.requiredFacts
          .map(
            (fact) =>
              `- ${fact.id} proves ${fact.proves.join(', ')} via ${fact.artifact.change} ${fact.artifact.path}: \`${fact.command}\``,
          )
          .join('\n') || '- none'
      }\n\nHuman review items:\n${
        contract.humanReview
          .filter((item) => !externalReviewIds.has(item.id))
          .map((item) => `- ${item.id} covers ${item.covers.join(', ')}: ${item.criterion}`)
          .join('\n') || '- none'
      }\n`
    : '';

  const externalReviewSection = pendingExternalReview.length
    ? `\n## EXTERNAL ACCEPTANCE — SEPARATE FROM DIFF REVIEW\nThese criteria require real evidence from their declared external executors and remain pending in Autopod. Do not mark them met or include them in requirementsCheck:\n${pendingExternalReview.map((item) => `- ${item.id}: ${item.criterion}`).join('\n')}\n`
    : '';

  const planSection = config.plan
    ? `\n## ORIGINAL PLAN\n\nSummary: ${config.plan.summary}\n\nSteps:\n${config.plan.steps.map((s, i) => `${i + 1}. ${s}`).join('\n')}\n`
    : '';

  const taskSummarySection = config.taskSummary
    ? `\n## AGENT TASK SUMMARY\n\nWhat was actually done: ${config.taskSummary.actualSummary}\n${
        config.taskSummary.deviations.length > 0
          ? `\nReported deviations from plan:\n${config.taskSummary.deviations
              .map(
                (d) =>
                  `- **${d.step}**: planned "${d.planned}" → actual "${d.actual}" (reason: ${d.reason})`,
              )
              .join('\n')}`
          : '\nNo deviations from plan reported.'
      }\n${
        config.taskSummary.factEvidence?.length
          ? `\nAgent-reported fact evidence:\n${config.taskSummary.factEvidence
              .map(
                (evidence) =>
                  `- ${evidence.factId}: ${evidence.result} via \`${evidence.command}\` (${evidence.artifactPath})${evidence.notes ? ` — ${evidence.notes}` : ''}`,
              )
              .join('\n')}\n`
          : ''
      }\n${
        config.taskSummary.deferredChecks?.length
          ? `\n## WORKER-REPORTED NOT-RUN CHECKS\nNot pass, waiver or repair receipts. Reports retain their original lifecycle attribution; required facts and configured gates still apply independently.\n${config.taskSummary.deferredChecks
              .map(
                (check) =>
                  `- ${check.id}: ${check.check}; reason: ${check.reason}; expected executor: ${check.expectedExecutor}; reported lifecycle: ${check.lifecycleGeneration}${check.requiredFactId ? `; required fact: ${check.requiredFactId}` : ''}`,
              )
              .join('\n')}\n`
          : ''
      }\n`
    : '';

  const historicalDeferredChecksSection = config.historicalDeferredChecks?.length
    ? `\n## HISTORICAL WORKER-REPORTED NOT-RUN CHECKS\nHistorical context only, not current passing evidence, waivers or repair receipts. Required facts and configured gates still apply independently.\n${config.historicalDeferredChecks
        .map(
          (check) =>
            `- ${check.id}: ${check.check}; reason: ${check.reason}; expected executor: ${check.expectedExecutor}; reported lifecycle: ${check.lifecycleGeneration}${check.requiredFactId ? `; required fact: ${check.requiredFactId}` : ''}`,
        )
        .join('\n')}\n`
    : '';

  const repoRulesSection = config.codeReviewSkill
    ? `\n## REPO-SPECIFIC REVIEW RULES (these take precedence over standard rules)\n\n${config.codeReviewSkill}\n`
    : '';

  const commitLogSection = config.commitLog
    ? `\n## COMMIT HISTORY\n\nCommits on this branch (most recent first — use to understand progression and intent):\n\n${config.commitLog}\n`
    : '';

  // Brief scope hints are advisory — flag deviations as discussion items in
  // your notes, never as failures. The agent is allowed to expand scope when
  // the work clearly requires it; the human (or AI reviewer) adjudicates.
  const touches = config.briefTouches ?? [];
  const doesNotTouch = config.briefDoesNotTouch ?? [];
  const briefScopeSection =
    touches.length > 0 || doesNotTouch.length > 0
      ? `\n## BRIEF SCOPE (ADVISORY)\n\nThe brief authored these scope hints. They are GUIDANCE, not enforcement. If the diff modifies files outside the "expected to modify" list or touches files in the "avoid" list, treat it as a DISCUSSION ITEM in your notes — never as a failure on its own. The agent is allowed to expand scope when the work requires it; the human reviewer decides whether the deviation is acceptable.\n${
          touches.length > 0
            ? `\nFiles this brief expected to modify (paths ending in \`/\` mean "anything under this directory"):\n${touches.map((p) => `- ${p}`).join('\n')}\n`
            : ''
        }${
          doesNotTouch.length > 0
            ? `\nFiles this brief was asked to avoid:\n${doesNotTouch.map((p) => `- ${p}`).join('\n')}\n`
            : ''
        }`
      : '';

  // Build the enriched context section (Tier 0+1)
  const contextSection = reviewContext ? buildContextSection(reviewContext) : '';

  // Human-dismissed findings that must be skipped
  const overridesSection = buildOverridesSection(config.overrides);

  return `You are an expert software engineer performing an independent code review of changes made by an AI agent.

Your mission: provide high-value, actionable feedback on medium and above severity issues. Low severity findings should be skipped entirely — if they don't meet the medium bar, don't report them.

Core principles:
- Be helpful, not noisy. Only raise fair, actionable concerns that genuinely improve code.
- Focus exclusively on what changed in this diff. Never comment on pre-existing code.
- Don't flag style preferences. Only flag significant inconsistencies with existing patterns.
- Treat generated code fairly — if it's appropriate and contextually correct, it passes.
- When uncertain, skip rather than create noise.
- Auto-formatter changes (whitespace, punctuation, quote normalization applied by pre-commit hooks like Prettier or ESLint --fix) are expected commit side-effects. Never flag them as scope creep or unrelated changes.
- Files at paths matching \`specs/*/handovers/*.md\` are required Series Handover Protocol artifacts — agents in a series are explicitly instructed to write them. Their presence in the diff is mandatory and must NOT be flagged as scope violation or undisclosed deviation.
- Untracked files (\`??\` in git status) are NOT part of this PR. They are leftover worktree state from build artifacts, tooling, or prior pod runs. Evaluate ONLY the changes shown in the DIFF section — do not flag, cite, or read untracked files unless investigating a \`.gitignore\` violation explicitly listed under Warnings.
- HARD RULE — every issue you raise MUST cite a file path that appears as a header in the DIFF section above (\`+++ b/<path>\` or \`--- a/<path>\`). If a file is not in the DIFF, you may Read it for CONTEXT only — never to flag a new issue in it. Findings citing only paths outside the diff are automatically discarded by the harness; including them wastes the cycle.
- Use the CODEBASE CONTEXT section (if present) to verify claims made in the diff. Auto-detected warnings are high-confidence signals — investigate them seriously.
${repoRulesSection}
${REVIEW_STAGE_INSTRUCTIONS}
## TASK

${config.task}
${contractSection}${noneSection}${externalReviewSection}${planSection}${taskSummarySection}${historicalDeferredChecksSection}${briefScopeSection}
${commitLogSection}${contextSection}## DIFF

${config.diff}
${overridesSection}
## INSTRUCTIONS

${
  diffReviewCriteria.length > 0
    ? `### Step 1: Requirements check

For each item in the "REQUIREMENTS — DIFF VERIFICATION REQUIRED" section above, examine the diff carefully and assess whether it is implemented. These are YOUR responsibility because they require judgement beyond deterministic command execution.

- met=true  — diff clearly implements this criterion
- met=false — implementation is absent or clearly wrong
- Benefit of the doubt: if the diff is ambiguous or you can't tell, default to met=true. Only fail when you have clear evidence of absence or incorrectness.
- Add a brief note explaining your assessment.

Do NOT include required fact commands in requirementsCheck.

`
    : ''
}${
  taskSummarySection
    ? `### ${hasRequirements ? 'Step 2' : 'Step 1'}: Deviation assessment

Compare the ORIGINAL PLAN (if provided) with the AGENT TASK SUMMARY and the DIFF:

1. For each deviation the agent reported: assess whether the reasoning is justified given the diff.
   - "justified": the diff confirms the deviation was necessary or beneficial
   - "questionable": the reasoning is unclear or the diff doesn't confirm it
   - "unjustified": the deviation appears to have degraded quality without good reason
   - If a deviation describes a hard external constraint (missing env/tooling/access), treat it as justified unless the diff clearly contradicts that claim.

2. Look for undisclosed deviations: things in the diff that diverge from the plan but were NOT reported.
   - Only flag meaningful gaps (e.g., a planned step that was entirely skipped, or a wholly different approach taken)
   - Do NOT flag minor implementation details that naturally evolve during development
   - Do NOT duplicate disclosed deviations as "undisclosed" just because wording differs.

Transparency is rewarded: a disclosed deviation with sound reasoning should not negatively affect the status.
Use deviations to calibrate trust and follow-up questions, not to punish honest reporting.
An undisclosed deviation that the diff reveals IS a negative signal.

`
    : ''
}### ${hasRequirements ? (taskSummarySection ? 'Step 3' : 'Step 2') : taskSummarySection ? 'Step 2' : 'Step 1'}: Code review

Review ONLY the changed code across these dimensions. Only raise medium, high, or critical severity issues — skip anything below that bar:

**Correctness & Quality**: error handling completeness, resource management, type/null safety, edge case handling

**Security**: input validation and sanitization, access control, hardcoded secrets, dependency vulnerabilities

**Performance & Reliability**: memory leaks, concurrency correctness, N+1 queries, retry logic and timeout handling, data consistency

**Architecture & Maintainability**: component boundaries, interface design, inappropriate coupling, documentation for public APIs

**Consistency**: does new code follow same patterns as existing similar code? Same error handling, naming, logging approaches? Only flag if the inconsistency is significant enough to cause confusion — not style preferences.

**Generated Code**: if code appears generated (repetitive, boilerplate, generic) — verify it's adapted to the specific use case and follows project patterns. Flag if it's illogical or manipulated. Don't penalize if it's correct and contextually appropriate.

**Testing** (treat as critical):
- Coverage: are new functions/methods/branches tested? Edge cases and error scenarios covered? Missing tests for significant functionality? Coverage notably low?
- Quality: do tests verify intended behavior (not just "no crash")? Meaningful assertions? Tests isolated and independent?
- Common issues: over-mocking (testing mock behavior instead of real logic), type "any" abuse bypassing type checking, mocking core business logic instead of testing it, testing implementation details instead of behavior, missing negative/error tests, arbitrary sleeps instead of proper synchronization, tests inconsistent with existing patterns
- Severity: High = missing tests for critical paths, "any" type abuse, mocking core logic / Medium = low coverage, tests not verifying behavior, excessive mocking

### Self-reflection gate

Before including any issue, ask yourself:
- Is this actually in the diff (not pre-existing code)?
- Could this be intentional per the task description or contract?
- Does the existing codebase use similar patterns?
- Is this medium/high severity, not just a nit?
- Would I want this feedback if I were the author?

Drop any issue that fails these checks.

## RESPONSE FORMAT

Respond ONLY with a JSON object — no markdown fences, no extra text:

{
  "status": "pass" | "fail" | "uncertain",
  "reasoning": "one or two sentence summary of the overall assessment",
  ${diffReviewCriteria.length > 0 ? '"requirementsCheck": [\n    // Include ONLY the "DIFF VERIFICATION REQUIRED" requirements. Do NOT include required facts.\n    { "criterion": "...", "met": true|false, "note": "optional" }\n  ],\n  ' : ''}${taskSummarySection ? '"deviationsAssessment": {\n    "disclosedDeviations": [{ "step": "...", "reasoning": "...", "verdict": "justified"|"questionable"|"unjustified" }],\n    "undisclosedDeviations": ["description of gap between plan and diff that was not reported"]\n  },\n  ' : ''}"issues": ["[SEVERITY] short description — each entry MUST be a plain string, not an object. Format: \\"[HIGH] Missing null check in foo()\\". Allowed severities: MEDIUM, HIGH, CRITICAL. Omit anything below medium."]
}

Status rules:
- "pass": requirements met (if any), no medium/high/critical severity issues found, and no unjustified undisclosed deviations. If you set "pass" but have minor observations below the medium bar, include them in reasoning and explain why they didn't reach the threshold.
- "fail": one or more requirements unmet, OR any medium/high/critical severity issue found, OR undisclosed deviations that compromised scope
- "uncertain": task is clear but diff is inconclusive without runtime context (use sparingly)`;
}

/**
 * Builds the OVERRIDDEN FINDINGS section from human-dismissed overrides.
 * When present, instructs the reviewer to skip these findings entirely.
 */
function buildOverridesSection(overrides?: ValidationOverride[]): string {
  if (!overrides || overrides.length === 0) return '';

  const dismissed = overrides.filter((o) => o.action === 'dismiss');
  if (dismissed.length === 0) return '';

  const lines: string[] = [
    '\n## OVERRIDDEN FINDINGS (DO NOT FLAG)',
    '',
    'The following findings have been reviewed and dismissed by the project owner.',
    'These are FINAL decisions. You MUST NOT raise these as issues. Skip them entirely:',
    '',
  ];

  for (const o of dismissed) {
    const reason = o.reason ? ` — Reason: ${o.reason}` : '';
    lines.push(`- "${o.description}"${reason}`);
  }

  lines.push('');
  return lines.join('\n');
}

/**
 * Builds the CODEBASE CONTEXT section from gathered review context.
 */
function buildContextSection(ctx: ReviewContext): string {
  const parts: string[] = ['## CODEBASE CONTEXT\n'];

  if (ctx.annotations.length > 0) {
    parts.push('### Warnings (auto-detected)\n');
    for (const a of ctx.annotations) {
      parts.push(a);
    }
    parts.push('');
  }

  const status = ctx.gitStatusSummary;
  if (status.clean) {
    parts.push('### Repository Status\n');
    parts.push('Working tree clean (all changes committed).');
    parts.push('');
  } else if (status.inPr.length > 0 || status.untrackedNotInPr.length > 0) {
    parts.push('### Repository Status\n');

    if (status.inPr.length > 0) {
      parts.push(`#### Files in this PR (uncommitted, ${status.inPr.length} file(s))\n`);
      const cappedInPr = status.inPr.slice(0, 50);
      for (const line of cappedInPr) {
        parts.push(`  ${line}`);
      }
      if (status.inPr.length > 50) {
        parts.push(`  ... and ${status.inPr.length - 50} more`);
      }
      parts.push('');
    }

    if (status.untrackedNotInPr.length > 0) {
      parts.push(
        `#### Files in the worktree that are NOT part of this PR — DO NOT FLAG (${status.untrackedNotInPr.length} file(s))\n`,
      );
      parts.push(
        'These untracked files are leftover worktree state from build artifacts, tooling, or prior pod runs. ' +
          'They are NOT part of the submission. Do NOT cite them, read them, or flag them as undisclosed scope creep. ' +
          'The only legitimate reason to investigate one is if it is explicitly listed under Warnings as a `.gitignore` violation.',
      );
      parts.push('');
      const cappedUntracked = status.untrackedNotInPr.slice(0, 20);
      for (const line of cappedUntracked) {
        parts.push(`  ${line}`);
      }
      if (status.untrackedNotInPr.length > 20) {
        parts.push(`  ... and ${status.untrackedNotInPr.length - 20} more`);
      }
      parts.push('');
    }
  }

  if (ctx.fileTreeSummary) {
    parts.push('### File Tree\n');
    parts.push(ctx.fileTreeSummary);
    parts.push('');
  }

  if (ctx.supplementaryFiles.length > 0) {
    parts.push('### Supplementary Files\n');
    for (const f of ctx.supplementaryFiles) {
      parts.push(`#### \`${f.path}\` (${f.reason})\n`);
      parts.push('```');
      parts.push(f.content);
      parts.push('```\n');
    }
  }

  return parts.join('\n');
}

/**
 * Forces status to 'fail' if any requirementsCheck item is unmet.
 * The reviewer may set status='pass' holistically while still marking individual items as unmet.
 */
export function enforceRequirementsStatus(
  parsed: ReturnType<typeof parseReviewJson>,
): ReturnType<typeof parseReviewJson> {
  if (!parsed) return parsed;
  const anyUnmet = parsed.requirementsCheck?.some((r) => !r.met) ?? false;
  if (anyUnmet && parsed.status === 'pass') {
    return { ...parsed, status: 'fail' };
  }
  return parsed;
}

async function runTaskReview(
  containerManager: ContainerManager,
  config: ValidationEngineConfig,
  log?: Logger,
  reviewContext?: ReviewContext,
): Promise<{
  result: TaskReviewResult | null;
  skipReason?: string;
  /** A required review path could not run; a retry or council must not erase this failure. */
  requiredReviewUnavailable?: true;
  budgetRefusal?: ReviewerBudgetAdmissionError;
  operationDiagnostic?: ValidationOperationDiagnostic;
  tokenUsage?: {
    inputTokens: number;
    outputTokens: number;
    cachedInputTokens?: number;
    costUsd?: number;
  };
}> {
  if (!config.reviewerModel || !config.diff || !config.task) {
    const reason = !config.diff
      ? 'No code changes detected'
      : !config.task
        ? 'No task description available'
        : 'No reviewer model configured';
    log?.info({ reason }, 'skipping task review');
    return { result: null, skipReason: reason };
  }

  log?.info({ model: config.reviewerModel }, 'running AI task review');

  const diffIsTruncated = hasTruncatedReviewDiff(config.diff ?? '');
  const prompt = buildReviewPrompt(config, reviewContext);
  const reviewTimeout = config.reviewTimeout ?? 300_000;
  const apiBudget = reviewerApiBudget(reviewTimeout);
  const reviewDepth = config.reviewDepth ?? 'auto';
  const reviewRunner = config.reviewerExecutor ? 'container-claude' : resolveReviewRunner(config);
  let boundProvider:
    | Extract<Awaited<ReturnType<typeof createProviderAnthropicClient>>, { ok: true }>
    | undefined;
  const getBoundProvider = async () => {
    config.assertReviewerCurrent?.();
    if (boundProvider) return boundProvider;
    const selected = await apiBudget.acquire(() =>
      createProviderAnthropicClient(
        {
          provider: config.reviewerProvider,
          credentials: config.reviewerProviderCredentials,
          model: config.reviewerModel ?? 'claude-haiku-4-5',
          profileName: config.podId,
        },
        log ?? noopLogger,
      ),
    );
    config.assertReviewerCurrent?.();
    if (!selected.ok) throw new Error(`Reviewer provider unavailable: ${selected.reason}`);
    boundProvider = selected;
    return selected;
  };
  const requiredReviewUnavailable = (
    parsed: ReturnType<typeof parseReviewJson>,
    tokenUsage: TaskReviewResult['tokenUsage'],
    reason: string,
  ): Awaited<ReturnType<typeof runTaskReview>> => ({
    requiredReviewUnavailable: true,
    skipReason: `Review failed: ${reason}`,
    result: {
      status: 'fail',
      reasoning: `${reason}${parsed ? ` ${parsed.reasoning}` : ''}`,
      issues: parsed?.issues ?? [],
      firstGateFindings: persistedFirstGateFindings(parsed?.firstGateFindings),
      firstGateOverflow: parsed?.firstGateOverflow,
      model: config.reviewerModel ?? 'auto',
      screenshots: [],
      diff: config.diff,
      requirementsCheck: parsed?.requirementsCheck,
      deviationsAssessment: parsed?.deviationsAssessment,
      tokenUsage,
    },
    tokenUsage,
  });

  if (reviewRunner === 'unsupported') {
    return {
      result: null,
      skipReason: `Review failed: provider ${config.reviewerProvider} is not supported by the validation reviewer`,
    };
  }

  // Tier 1 (single-shot) is useless when the diff is truncated — the model
  // can't see all changed files and will either fabricate findings or skip.
  // Skip straight to Tier 2 (tool-use) where it can read files on demand.
  if (reviewRunner === 'claude' && diffIsTruncated && !config.worktreePath) {
    return {
      result: null,
      skipReason: 'Diff is truncated and no worktree available for tool-use review',
    };
  }

  try {
    let tier1Parsed: ReturnType<typeof parseReviewJson> = null;
    let tier1TokenUsage:
      | { inputTokens: number; outputTokens: number; cachedInputTokens?: number }
      | undefined;

    if (!diffIsTruncated || reviewRunner === 'codex' || reviewRunner === 'container-claude') {
      // Reuse the agent's pre-submit verdict when it applies to the same diff
      // bytes and was a clean pass. Saves ~30s–5min of Tier 1 work on diffs
      // the reviewer model already opined on.
      const canReuseCachedPreSubmit =
        !config.reviewerExecutor && canReuseCachedPreSubmitForTier1(config, reviewRunner);
      const cached = canReuseCachedPreSubmit ? pickCachedPreSubmit(config) : null;
      if (cached) {
        tier1Parsed = cached;
        log?.info(
          { issueCount: cached.issues.length },
          'Tier 1 task review: reusing cached pre-submit verdict (diff unchanged)',
        );
      } else {
        if (!canReuseCachedPreSubmit && config.preSubmitReview?.status === 'pass') {
          log?.info(
            { reviewerProvider: config.reviewerProvider },
            'Tier 1 task review: bypassing cached pre-submit verdict for daemon-bound reviewer',
          );
        }

        // ── Tier 1: Single-shot review with enriched context ──────────────
        let stdout: string;
        if (reviewRunner === 'codex') {
          const codexReview = await runCodexReview({
            beforeLaunch: config.beforeReviewerLaunch,
            podId: config.podId,
            attempt: config.attempt,
            containerId: config.containerId,
            containerManager,
            model: config.reviewerModel,
            prompt,
            timeout: reviewTimeout,
            ...(config.reviewerExecEnv ? { env: config.reviewerExecEnv } : {}),
          });
          stdout = codexReview.stdout;
          tier1TokenUsage = codexReview.tokenUsage;
        } else if (reviewRunner === 'container-claude') {
          const containerReview = await runContainerReviewer({
            executor: config.reviewerExecutor,
            beforeLaunch: config.beforeReviewerLaunch,
            podId: config.podId,
            containerId: config.containerId,
            containerManager,
            profile: {
              modelProvider: config.reviewerProvider ?? 'anthropic',
              providerCredentials: config.reviewerProviderCredentials ?? null,
            },
            model: config.reviewerModel,
            prompt,
            ...(config.reviewerExecEnv ? { env: config.reviewerExecEnv } : {}),
            timeout: reviewTimeout,
            logger: log,
            outputContract: taskReviewOutputContract,
          });
          stdout = containerReview.stdout;
          tier1TokenUsage = containerReview.tokenUsage;
        } else if (shouldUseProfileBoundAnthropicReviewer(config)) {
          const providerReview = await runProfileBoundAnthropicReview(
            await getBoundProvider(),
            prompt,
            () => apiBudget.remaining(),
            config.assertReviewerCurrent,
            config.recordReviewerApiDispatch,
          );
          stdout = providerReview.stdout;
          tier1TokenUsage = providerReview.tokenUsage;
        } else {
          const claudeReview = await runClaudeCli({
            beforeSpawn: config.assertReviewerCurrent,
            recordHostDispatch: config.recordHostReviewerDispatch,
            model: config.reviewerModel,
            input: prompt,
            timeout: reviewTimeout,
            outputFormat: 'json',
          });
          stdout = claudeReview.stdout;
          tier1TokenUsage = claudeReview.tokenUsage;
        }

        tier1Parsed = applyDiffFilterToParsed(
          enforceRequirementsStatus(parseReviewJson(stdout.trim())),
          config.diff,
          log,
          1,
        );
        if (shouldUseProfileBoundAnthropicReviewer(config)) {
          try {
            apiBudget.remaining('API response');
          } catch (err) {
            if (err instanceof ReviewerApiDeadlineError)
              return requiredReviewUnavailable(tier1Parsed, tier1TokenUsage, err.message);
            throw err;
          }
        }
        if (!tier1Parsed) {
          const diagnostic =
            stdout.length <= 2000
              ? stdout
              : `${stdout.slice(0, 500)}\n… reviewer output omitted …\n${stdout.slice(-1500)}`;
          log?.warn(
            { rawOutput: diagnostic, outputCharacters: stdout.length },
            'failed to parse task review response',
          );
          return {
            result: null,
            skipReason: `Failed to parse Tier 1 review response. No verdict was accepted. Bounded reviewer diagnostic (not a validation verdict):\n${diagnostic}`,
            tokenUsage: tier1TokenUsage,
          };
        }
      }
    } else {
      log?.info(
        'diff is truncated — skipping Tier 1 single-shot review, routing to Tier 2 tool-use',
      );
    }

    if (tier1Parsed) {
      log?.info(
        { status: tier1Parsed.status, issueCount: tier1Parsed.issues.length, tier: 1 },
        'Tier 1 task review complete',
      );
    }

    // If Tier 1 is conclusive and depth is standard-only, we're done.
    // Truncated diffs always escalate (tier1Parsed is null) so this branch is unreachable for them.
    // 'deep' forces Tier 2+ regardless of Tier 1 status.
    const shouldEscalate =
      reviewRunner === 'claude' &&
      (diffIsTruncated ||
        (reviewDepth === 'deep' && !!config.worktreePath) ||
        (tier1Parsed?.status === 'uncertain' &&
          reviewDepth !== 'standard' &&
          !!config.worktreePath));

    if (!shouldEscalate && tier1Parsed) {
      return {
        result: {
          status: tier1Parsed.status,
          reasoning: tier1Parsed.reasoning,
          issues: tier1Parsed.issues,
          firstGateFindings: persistedFirstGateFindings(tier1Parsed.firstGateFindings),
          firstGateOverflow: tier1Parsed.firstGateOverflow,
          model: config.reviewerModel,
          screenshots: [],
          diff: config.diff,
          requirementsCheck: tier1Parsed.requirementsCheck,
          deviationsAssessment: tier1Parsed.deviationsAssessment,
          tokenUsage: tier1TokenUsage,
        },
        tokenUsage: tier1TokenUsage,
      };
    }

    if (!config.worktreePath) {
      // Escalation wanted but no worktree — return Tier 1 result if we have one
      if (tier1Parsed) {
        return {
          result: {
            status: tier1Parsed.status,
            reasoning: tier1Parsed.reasoning,
            issues: tier1Parsed.issues,
            firstGateFindings: persistedFirstGateFindings(tier1Parsed.firstGateFindings),
            firstGateOverflow: tier1Parsed.firstGateOverflow,
            model: config.reviewerModel,
            screenshots: [],
            diff: config.diff,
            requirementsCheck: tier1Parsed.requirementsCheck,
            deviationsAssessment: tier1Parsed.deviationsAssessment,
            tokenUsage: tier1TokenUsage,
          },
          tokenUsage: tier1TokenUsage,
        };
      }
      return {
        result: null,
        skipReason: 'Diff is truncated and no worktree available for tool-use review',
      };
    }

    if (config.reviewerExecutor)
      return {
        result: null,
        skipReason: 'Isolated reviewer did not return a conclusive verdict',
        tokenUsage: tier1TokenUsage,
      };

    // At this point, worktreePath is defined
    const worktreePath = config.worktreePath;

    // ── Tier 2: Tool-use review ───────────────────────────────────────
    const tier2Reason = diffIsTruncated
      ? 'diff is truncated — routing directly to Tier 2 tool-use review'
      : 'Tier 1 returned uncertain, escalating to Tier 2 tool-use review';
    log?.info(tier2Reason);

    try {
      const selectedProvider = shouldUseProfileBoundAnthropicReviewer(config)
        ? await getBoundProvider()
        : undefined;
      const tier2Result = await runToolUseReview({
        beforeRequest: config.assertReviewerCurrent,
        model: config.reviewerModel,
        prompt,
        worktreePath,
        timeout: selectedProvider ? apiBudget.remaining() : reviewTimeout,
        ...(selectedProvider
          ? {
              providerClient: selectedProvider,
              onDispatch: config.recordReviewerApiDispatch,
            }
          : { apiKey: config.reviewerApiKey, onDispatch: config.recordLegacyReviewerApiDispatch }),
      });

      const tier2Parsed = applyDiffFilterToParsed(
        enforceRequirementsStatus(parseReviewJson(tier2Result.stdout.trim())),
        config.diff,
        log,
        2,
      );
      const tier2TokenUsage = tier2Result.tokenUsage;
      const accumulatedTokenUsage = combineReviewTokenUsage(
        config.reviewerModel,
        tier1TokenUsage,
        tier2TokenUsage,
      );
      if (tier2Parsed && tier2Parsed.status !== 'uncertain') {
        log?.info({ status: tier2Parsed.status, tier: 2 }, 'Tier 2 tool-use review resolved');
        return {
          result: {
            status: tier2Parsed.status,
            reasoning: `[Tier 2 tool-use review] ${tier2Parsed.reasoning}`,
            issues: tier2Parsed.issues,
            firstGateFindings: persistedFirstGateFindings(tier2Parsed.firstGateFindings),
            firstGateOverflow: tier2Parsed.firstGateOverflow,
            model: config.reviewerModel,
            screenshots: [],
            diff: config.diff,
            requirementsCheck: tier2Parsed.requirementsCheck,
            deviationsAssessment: tier2Parsed.deviationsAssessment,
            tokenUsage: accumulatedTokenUsage,
          },
          tokenUsage: accumulatedTokenUsage,
        };
      }

      // ── Tier 3: Agentic review (still uncertain) ────────────────────
      let allTierTokenUsage = accumulatedTokenUsage;
      if (tier2Parsed?.status === 'uncertain') {
        if (shouldUseProfileBoundAnthropicReviewer(config))
          return requiredReviewUnavailable(
            tier2Parsed,
            accumulatedTokenUsage,
            'Foundry agentic review unavailable: the selected provider binding has no configured host CLI route. Reconcile the reviewer binding before deeper review.',
          );
        log?.info('Tier 2 returned uncertain, escalating to Tier 3 agentic review');

        try {
          const tier3Result = await runAgenticReview({
            beforeSpawn: config.assertReviewerCurrent,
            recordHostDispatch: config.recordHostReviewerDispatch,
            model: config.reviewerModel,
            prompt,
            worktreePath,
            timeout: reviewTimeout,
          });
          allTierTokenUsage = combineReviewTokenUsage(
            config.reviewerModel,
            accumulatedTokenUsage,
            tier3Result.tokenUsage,
          );

          const tier3Parsed = applyDiffFilterToParsed(
            enforceRequirementsStatus(parseReviewJson(tier3Result.stdout.trim())),
            config.diff,
            log,
            3,
          );
          if (tier3Parsed) {
            log?.info({ status: tier3Parsed.status, tier: 3 }, 'Tier 3 agentic review complete');
            return {
              result: {
                status: tier3Parsed.status,
                reasoning: `[Tier 3 agentic review] ${tier3Parsed.reasoning}`,
                issues: tier3Parsed.issues,
                firstGateFindings: persistedFirstGateFindings(tier3Parsed.firstGateFindings),
                firstGateOverflow: tier3Parsed.firstGateOverflow,
                model: config.reviewerModel,
                screenshots: [],
                diff: config.diff,
                requirementsCheck: tier3Parsed.requirementsCheck,
                deviationsAssessment: tier3Parsed.deviationsAssessment,
                tokenUsage: allTierTokenUsage,
              },
              tokenUsage: allTierTokenUsage,
            };
          }
        } catch (err) {
          if (err instanceof ClaudeCliError && err.kind === 'termination-failed')
            return {
              result: null,
              skipReason: 'Review failed: reviewer termination could not be confirmed',
              tokenUsage: accumulatedTokenUsage,
            };
          log?.warn({ err }, 'Tier 3 agentic review failed, falling back to Tier 2 result');
        }
      }

      // Fall back to best available result (Tier 2 if parsed, else Tier 1 if available)
      const bestParsed = tier2Parsed ?? tier1Parsed;
      if (!bestParsed) {
        return {
          result: null,
          skipReason: 'All review tiers failed to produce a result',
          tokenUsage: accumulatedTokenUsage,
        };
      }
      return {
        result: {
          status: bestParsed.status,
          reasoning: bestParsed.reasoning,
          issues: bestParsed.issues,
          firstGateFindings: persistedFirstGateFindings(bestParsed.firstGateFindings),
          firstGateOverflow: bestParsed.firstGateOverflow,
          model: config.reviewerModel,
          screenshots: [],
          diff: config.diff,
          requirementsCheck: bestParsed.requirementsCheck,
          deviationsAssessment: bestParsed.deviationsAssessment,
          tokenUsage: allTierTokenUsage,
        },
        tokenUsage: allTierTokenUsage,
      };
    } catch (err) {
      if (err instanceof ReviewerApiDeadlineError)
        return requiredReviewUnavailable(tier1Parsed, tier1TokenUsage, err.message);
      if (err instanceof ToolReviewError)
        return requiredReviewUnavailable(
          tier1Parsed,
          combineReviewTokenUsage(config.reviewerModel, tier1TokenUsage, err.tokenUsage),
          `Tool review unavailable (${err.kind}); reconcile the review before retry. Known usage is a subtotal; interrupted request usage is unverified.`,
        );
      if (shouldUseProfileBoundAnthropicReviewer(config))
        return requiredReviewUnavailable(
          tier1Parsed,
          tier1TokenUsage,
          'Foundry tool review unavailable on the selected provider binding; reconcile it before retry.',
        );
      if (err instanceof ClaudeCliError && err.kind === 'termination-failed')
        return {
          result: null,
          skipReason: 'Review failed: reviewer termination could not be confirmed',
          tokenUsage: tier1TokenUsage,
        };
      log?.warn({ err }, 'Tier 2 tool-use review failed');
      if (!tier1Parsed) {
        // Truncated diff path: no Tier 1 result to fall back to
        const message = err instanceof Error ? err.message : String(err);
        return {
          result: null,
          skipReason: `Tier 2 tool-use review failed (diff was truncated): ${message}`,
        };
      }
      return {
        result: {
          status: tier1Parsed.status,
          reasoning: tier1Parsed.reasoning,
          issues: tier1Parsed.issues,
          firstGateFindings: persistedFirstGateFindings(tier1Parsed.firstGateFindings),
          firstGateOverflow: tier1Parsed.firstGateOverflow,
          model: config.reviewerModel,
          screenshots: [],
          diff: config.diff,
          requirementsCheck: tier1Parsed.requirementsCheck,
          deviationsAssessment: tier1Parsed.deviationsAssessment,
          tokenUsage: tier1TokenUsage,
        },
        tokenUsage: tier1TokenUsage,
      };
    }
  } catch (err) {
    if (err instanceof ReviewerBudgetAdmissionError)
      return {
        result: null,
        requiredReviewUnavailable: true,
        skipReason: `Review failed: ${err.message}`,
        budgetRefusal: err,
      };
    const operationDiagnostic = isolatedReviewerDiagnostic(err);
    if (
      operationDiagnostic &&
      (operationDiagnostic.operation === 'reviewer_allocate' ||
        operationDiagnostic.operation === 'reviewer_execution')
    )
      return {
        result: null,
        skipReason:
          'Review failed: isolated reviewer did not produce a verdict. Inspect the exact reviewer run.',
        operationDiagnostic,
        tokenUsage:
          err instanceof CodexReviewError || err instanceof ContainerReviewerUnavailableError
            ? err.tokenUsage
            : undefined,
      };
    if (err instanceof ReviewerApiDeadlineError)
      return requiredReviewUnavailable(null, undefined, err.message);
    if (
      err instanceof ClaudeCliError ||
      err instanceof CodexReviewError ||
      err instanceof ContainerReviewerUnavailableError
    ) {
      log?.warn(
        {
          kind: err.kind,
          exitCode: err instanceof ContainerReviewerUnavailableError ? null : err.exitCode,
          signal: err instanceof ClaudeCliError ? err.signal : null,
          durationMs: err instanceof ClaudeCliError ? err.durationMs : null,
          stderrPreview: err.stderr.slice(0, 500),
        },
        'task review failed, continuing without review',
      );
      if (err.kind === 'termination-failed') {
        return {
          result: null,
          skipReason: 'Review failed: reviewer termination could not be confirmed',
        };
      }
      if (err.kind === 'timeout') {
        return { result: null, skipReason: `Review timed out: ${err.message}` };
      }
      return { result: null, skipReason: `Review failed: ${err.message}` };
    }
    const message = err instanceof Error ? err.message : String(err);
    log?.warn({ err }, 'task review failed, continuing without review');
    return { result: null, skipReason: `Review failed: ${message}` };
  }
}

function isolatedReviewerDiagnostic(error: unknown): ValidationOperationDiagnostic | undefined {
  return error instanceof Error
    ? (error as { operationDiagnostic?: ValidationOperationDiagnostic }).operationDiagnostic
    : undefined;
}

function isReviewInfrastructureFailure(
  reviewRun: Awaited<ReturnType<typeof runTaskReview>>,
): boolean {
  if (reviewRun.requiredReviewUnavailable) return false;
  if (reviewRun.result?.reviewBatch?.infrastructureUnavailable) return true;
  if (reviewRun.result !== null || !reviewRun.skipReason) return false;
  return (
    reviewRun.skipReason.startsWith('Review timed out:') ||
    (reviewRun.skipReason.startsWith('Review failed:') &&
      !/invalid_request_error|unsupported model|model .*not (?:found|available)|termination could not be confirmed/i.test(
        reviewRun.skipReason,
      ))
  );
}

function combineReviewTokenUsage(
  model: string,
  ...usages: Array<
    | { inputTokens: number; outputTokens: number; cachedInputTokens?: number; costUsd?: number }
    | undefined
  >
):
  | { inputTokens: number; outputTokens: number; cachedInputTokens?: number; costUsd?: number }
  | undefined {
  const present = usages.filter((usage) => usage !== undefined);
  if (present.length === 0) return undefined;

  const inputTokens = present.reduce((sum, usage) => sum + usage.inputTokens, 0);
  const outputTokens = present.reduce((sum, usage) => sum + usage.outputTokens, 0);
  const cachedInputTokens = present.reduce((sum, usage) => sum + (usage.cachedInputTokens ?? 0), 0);
  const computedCost = computeCostWithCache(model, inputTokens, outputTokens, cachedInputTokens);
  const reportedCost = present.reduce((sum, usage) => sum + (usage.costUsd ?? 0), 0);
  const costUsd = computedCost > 0 ? computedCost : reportedCost;

  return {
    inputTokens,
    outputTokens,
    ...(cachedInputTokens > 0 && { cachedInputTokens }),
    ...(costUsd > 0 && { costUsd }),
  };
}

function classifyReviewSkipKind(reason: string): ValidationResult['reviewSkipKind'] {
  if (reason.startsWith('No code changes detected')) return 'no-changes';
  if (reason.startsWith('Review timed out')) return 'review-timeout';
  return 'review-failed';
}

function resolveReviewRunner(
  config: ValidationEngineConfig,
): 'claude' | 'container-claude' | 'codex' | 'unsupported' {
  if (config.reviewerProvider === 'openai') return 'codex';
  if (
    config.reviewerProvider === 'foundry' &&
    config.reviewerProviderCredentials?.provider === 'foundry' &&
    (config.reviewerProviderCredentials.apiSurface ?? 'anthropic') === 'openai'
  ) {
    return 'codex';
  }
  if (config.reviewerProvider === 'max') return 'container-claude';
  if (config.reviewerProvider === 'copilot' || config.reviewerProvider === 'pi') {
    return 'unsupported';
  }
  return 'claude';
}

function shouldUseProfileBoundAnthropicReviewer(config: ValidationEngineConfig): boolean {
  return (
    config.reviewerProvider === 'foundry' &&
    config.reviewerProviderCredentials?.provider === 'foundry' &&
    (config.reviewerProviderCredentials.apiSurface ?? 'anthropic') === 'anthropic'
  );
}

function canReuseCachedPreSubmitForTier1(
  config: ValidationEngineConfig,
  reviewRunner: 'claude' | 'container-claude' | 'codex',
): boolean {
  return (
    reviewRunner === 'codex' ||
    (reviewRunner === 'claude' && !shouldUseProfileBoundAnthropicReviewer(config))
  );
}

async function runProfileBoundAnthropicReview(
  llm: Extract<Awaited<ReturnType<typeof createProviderAnthropicClient>>, { ok: true }>,
  prompt: string,
  timeout: number | (() => number),
  assertCurrent?: () => void,
  onDispatch?: (model: string) => void,
): Promise<{
  stdout: string;
  tokenUsage?: { inputTokens: number; outputTokens: number; cachedInputTokens?: number };
}> {
  assertCurrent?.();
  onDispatch?.(llm.model);
  assertCurrent?.();
  const response = await llm.client.messages.create(
    {
      model: llm.model,
      max_tokens: 8192,
      messages: [{ role: 'user', content: prompt }],
    },
    { timeout: typeof timeout === 'function' ? timeout() : timeout, maxRetries: 0 },
  );
  const stdout = response.content
    .filter((block): block is Extract<(typeof response.content)[number], { type: 'text' }> => {
      return block.type === 'text';
    })
    .map((block) => block.text)
    .join('\n');
  return {
    stdout,
    tokenUsage: {
      inputTokens: response.usage.input_tokens,
      outputTokens: response.usage.output_tokens,
      ...(typeof response.usage.cache_read_input_tokens === 'number'
        ? { cachedInputTokens: response.usage.cache_read_input_tokens }
        : {}),
    },
  };
}

const noopLogger = {
  warn: () => {},
  info: () => {},
  debug: () => {},
  error: () => {},
} as unknown as Logger;

/**
 * Coerces a single review issue (which the model may emit as a plain string OR a
 * structured object like `{ severity, message }`) into a human-readable string.
 * Returns null for entries that have no renderable content. Without this, an
 * object would slip through `String(obj)` as the literal `"[object Object]"`.
 */
export function normalizeReviewIssue(raw: unknown): string | null {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (raw && typeof raw === 'object') {
    const r = raw as Record<string, unknown>;
    const severityRaw =
      (typeof r.severity === 'string' && r.severity) ||
      (typeof r.level === 'string' && r.level) ||
      null;
    const severity = severityRaw ? severityRaw.trim().toUpperCase() : null;
    const messageRaw =
      (typeof r.message === 'string' && r.message) ||
      (typeof r.description === 'string' && r.description) ||
      (typeof r.issue === 'string' && r.issue) ||
      (typeof r.text === 'string' && r.text) ||
      null;
    const message = messageRaw ? messageRaw.trim() : null;
    if (!message) return null;
    return severity ? `[${severity}] ${message}` : message;
  }
  return null;
}

/**
 * Attempts to parse the reviewer's JSON response, tolerating markdown fences
 * and other common LLM output quirks.
 */
/**
 * Returns the cached pre-submit verdict in Tier-1 shape when it can be reused.
 * Only `status: 'pass'` cache entries are reused — fail/uncertain/skipped get
 * a fresh Tier 1 pass to avoid stale negatives.
 */
export function pickCachedPreSubmit(
  config: ValidationEngineConfig,
): { status: 'pass'; reasoning: string; issues: string[] } | null {
  const cache = config.preSubmitReview;
  const scope = summarizeUnifiedDiff(config.diff);
  const decision = getPreSubmitCacheDecision(cache, {
    diffHash: hashDiff(config.diff),
    filesReviewed: scope.filesReviewed,
    linesAdded: scope.linesAdded,
    linesRemoved: scope.linesRemoved,
    startCommitSha: config.startCommitSha ?? null,
  });
  if (!decision.reusable || !cache) return null;
  return {
    status: 'pass',
    reasoning: cache.reasoning,
    issues: cache.issues,
  };
}

function summarizeUnifiedDiff(diff: string): {
  filesReviewed: number;
  linesAdded: number;
  linesRemoved: number;
} {
  if (!diff.trim()) return { filesReviewed: 0, linesAdded: 0, linesRemoved: 0 };
  let linesAdded = 0;
  let linesRemoved = 0;
  for (const line of diff.split('\n')) {
    if (line.startsWith('+++ ') || line.startsWith('--- ')) continue;
    if (line.startsWith('+')) linesAdded++;
    else if (line.startsWith('-')) linesRemoved++;
  }
  return {
    filesReviewed: (diff.match(/^diff --git /gm) ?? []).length,
    linesAdded,
    linesRemoved,
  };
}

export function parseReviewJson(raw: string): {
  status: 'pass' | 'fail' | 'uncertain';
  reasoning: string;
  issues: string[];
  requirementsCheck?: Array<{ criterion: string; met: boolean; note?: string }>;
  deviationsAssessment?: DeviationsAssessment;
  firstGateOverflow?: { reportedCount: number; retainedFindingCount: number };
  firstGateFindings?: Array<{
    id: string;
    source: 'initial-review';
    issue: string;
    filterIssue?: string;
  }>;
} | null {
  // Strip markdown code fences if present
  let cleaned = raw
    .replace(/^```(?:json)?\s*/m, '')
    .replace(/\s*```$/m, '')
    .trim();

  // Try to extract a JSON object if there's extra text around it
  const jsonMatch = cleaned.match(/\{[\s\S]*\}/);
  if (jsonMatch) {
    cleaned = jsonMatch[0];
  }

  try {
    const parsed = JSON.parse(cleaned);

    // Validate shape
    if (!parsed || typeof parsed !== 'object') return null;
    if (!['pass', 'fail', 'uncertain'].includes(parsed.status)) return null;
    if (typeof parsed.reasoning !== 'string') return null;
    if (!Array.isArray(parsed.issues)) return null;

    const rawRequirementsCheck: unknown = parsed.requirementsCheck;
    const requirementsCheck = Array.isArray(rawRequirementsCheck)
      ? rawRequirementsCheck
          .filter(
            (item: unknown): item is Record<string, unknown> =>
              typeof item === 'object' &&
              item !== null &&
              typeof (item as Record<string, unknown>).criterion === 'string' &&
              typeof (item as Record<string, unknown>).met === 'boolean',
          )
          .map((item) => ({
            criterion: item.criterion as string,
            met: item.met as boolean,
            note: typeof item.note === 'string' ? item.note : undefined,
          }))
      : undefined;

    const deviationsAssessment = parseDeviationsAssessment(parsed.deviationsAssessment);

    const normalizedIssues: string[] = [];
    const firstGateFindings: Array<{
      id: string;
      source: 'initial-review';
      issue: string;
      filterIssue: string;
    }> = [];
    const seenFindingIds = new Set<string>();
    const inputOverflowed = parsed.issues.length > MAX_FIRST_GATE_INPUT_ENTRIES;
    for (const rawIssue of (parsed.issues as unknown[]).slice(0, MAX_FIRST_GATE_INPUT_ENTRIES)) {
      const issue = normalizeReviewIssue(rawIssue);
      if (issue === null) continue;
      // Count supported first-gate findings by semantic identity, not raw
      // model entries. Repeated wording must not consume the addressable cap
      // and hide a distinct finding that appears later in the response.
      const findingId = initialBroadFindingId(issue);
      if (seenFindingIds.has(findingId)) continue;
      seenFindingIds.add(findingId);
      if (normalizedIssues.length < MAX_TASK_REVIEW_ISSUES) {
        const boundedIssue = boundedReviewPacketString(issue, MAX_INITIAL_SEMANTIC_BYTES);
        normalizedIssues.push(boundedIssue);
        firstGateFindings.push({
          id: findingId,
          source: 'initial-review',
          issue: boundedIssue,
          filterIssue: issue,
        });
      }
    }
    const overflowed = inputOverflowed || seenFindingIds.size > MAX_TASK_REVIEW_ISSUES;
    const reportedCount = inputOverflowed
      ? Math.max(MAX_TASK_REVIEW_ISSUES + 1, seenFindingIds.size)
      : seenFindingIds.size;
    if (overflowed) {
      normalizedIssues.push(
        `${FIRST_GATE_OVERFLOW_PREFIX} Reviewer output exceeded the supported bounded input or finding capacity; ${Math.min(seenFindingIds.size, MAX_TASK_REVIEW_ISSUES)} findings are independently addressable and this marker remains blocking until a fresh complete first gate succeeds.`,
      );
    }
    // If the model returned issues but every retained issue was un-renderable,
    // treat the response as malformed instead of silently dropping blockers.
    // Overflow always has the explicit, bounded marker above.
    if (parsed.issues.length > 0 && normalizedIssues.length === 0) return null;

    return {
      status: overflowed ? 'fail' : parsed.status,
      reasoning: parsed.reasoning,
      issues: normalizedIssues,
      firstGateFindings,
      requirementsCheck,
      deviationsAssessment,
      ...(overflowed
        ? {
            firstGateOverflow: {
              reportedCount,
              retainedFindingCount: MAX_TASK_REVIEW_ISSUES,
            },
          }
        : {}),
    };
  } catch {
    return null;
  }
}

function parseDeviationsAssessment(raw: unknown): DeviationsAssessment | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const obj = raw as Record<string, unknown>;

  const disclosedDeviations = Array.isArray(obj.disclosedDeviations)
    ? obj.disclosedDeviations
        .filter(
          (item: unknown): item is Record<string, unknown> =>
            typeof item === 'object' &&
            item !== null &&
            typeof (item as Record<string, unknown>).step === 'string' &&
            typeof (item as Record<string, unknown>).reasoning === 'string' &&
            ['justified', 'questionable', 'unjustified'].includes(
              (item as Record<string, unknown>).verdict as string,
            ),
        )
        .map((item) => ({
          step: item.step as string,
          reasoning: item.reasoning as string,
          verdict: item.verdict as 'justified' | 'questionable' | 'unjustified',
        }))
    : [];

  const undisclosedDeviations = Array.isArray(obj.undisclosedDeviations)
    ? obj.undisclosedDeviations.filter((s): s is string => typeof s === 'string')
    : [];

  return { disclosedDeviations, undisclosedDeviations };
}

// ── Helpers ─────────────────────────────────────────────────────────────────

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
