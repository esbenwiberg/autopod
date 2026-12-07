import type { ScanFinding } from '@autopod/shared';
import { AutopodError, processContent } from '@autopod/shared';
import {
  type CodexSandboxConfigOperation,
  CodexSandboxStartRefusal,
} from '../containers/codex-sandbox-start-refusal.js';
import { ExecInterruptedError, ExecNotDispatchedError } from '../containers/exec-exit-evidence.js';
import type { CompletionDiagnosticsCaptured } from './completion-ports.js';

const SECURITY_SCAN_FINDING_LOG_LIMIT = 20;
const CODEX_CONFIG_OPERATION_LABELS: Record<CodexSandboxConfigOperation, string> = {
  upload: 'runtime config upload',
  install: 'runtime config install',
  readability: 'runtime config readability check',
};

export type OperatorFailurePhase = 'setup' | 'agent' | 'validation' | 'completion';

export function summarizeAgentCompletionBlocker(result: string): string | null {
  const normalized = result.toLowerCase();
  if (normalized.includes('bwrap: no permissions to create a new namespace')) {
    return 'Agent could not run shell commands: bwrap cannot create a namespace.';
  }
  if (normalized.includes('blocked by the execution environment')) {
    return 'Agent reported it was blocked by the execution environment.';
  }
  if (normalized.includes("can't inspect files") && normalized.includes('edit code')) {
    return 'Agent reported it could not inspect or edit files.';
  }
  return null;
}

export function formatElapsedDuration(durationMs: number): string {
  return `${(durationMs / 1_000).toFixed(1)}s`;
}

export function sanitizeSecurityScanLogValue(value: string | undefined, fallback: string): string {
  const normalized = value?.replace(/\s+/g, ' ').trim().slice(0, 400);
  if (!normalized) return fallback;
  const sanitized = processContent(normalized, {
    sanitization: { preset: 'standard' },
  }).text.trim();
  return sanitized || fallback;
}

export function sanitizeFailureReason(raw: unknown, prefix: string): string {
  const message = raw instanceof Error && raw.message.trim().length > 0 ? raw.message : String(raw);
  const sanitized = processContent(message.slice(0, 1200), {
    sanitization: { preset: 'standard' },
  }).text.trim();
  return `${prefix}: ${sanitized || 'unknown error'}`;
}

export function operatorErrorMessage(err: unknown, phase: OperatorFailurePhase): string {
  // Host capacity is not a pod defect: keep its code visible instead of the
  // generic setup prefix so operators free host capacity rather than debug the pod.
  if (err instanceof AutopodError && err.code === 'HOST_NETWORK_CAPACITY')
    return sanitizeFailureReason(err, 'Pod could not start (HOST_NETWORK_CAPACITY)');
  if (
    phase === 'agent' &&
    err instanceof CodexSandboxStartRefusal &&
    err.boundary === 'runtime-config'
  ) {
    const operation = err.configOperation
      ? CODEX_CONFIG_OPERATION_LABELS[err.configOperation]
      : 'runtime configuration';
    return `Could not start this Codex invocation: ${operation} failed (HTTP ${err.statusCode}).`;
  }
  if (phase === 'agent' && err instanceof ExecNotDispatchedError)
    return sanitizeFailureReason(err, 'Could not start the agent command');
  const prefix =
    phase === 'setup'
      ? 'Pod setup failed before the agent could finish'
      : phase === 'validation'
        ? 'Pod failed during validation'
        : phase === 'completion'
          ? 'Pod failed while finalizing after the agent run'
          : 'Pod failed while the agent was running';
  if (
    phase === 'setup' &&
    err instanceof ExecInterruptedError &&
    err.execution?.cause === 'timeout'
  ) {
    const { timeoutMs, cleanup, observedExitCode } = err.execution;
    const timeout = timeoutMs === undefined ? '' : ` after ${timeoutMs}ms`;
    const outcome =
      observedExitCode === undefined
        ? 'Command exit is unverified.'
        : `Command exit observed with code ${observedExitCode}.`;
    const diagnostic = err.diagnostic ? `; ${err.diagnostic}` : '';
    return sanitizeFailureReason(
      `Setup command timed out${timeout}${diagnostic}; cleanup ${cleanup}. ${outcome}`,
      prefix,
    );
  }
  return sanitizeFailureReason(err, prefix);
}

export function describeSyncFailure(err: unknown): string {
  if (err instanceof Error && err.message.trim()) {
    return `${err.name}: ${err.message}`;
  }
  return String(err);
}

export function createCompletionDiagnostics(captured: CompletionDiagnosticsCaptured) {
  const { emitActivityError } = captured;

  function emitBlockingSecurityScanFindings(podId: string, findings: ScanFinding[]): void {
    const findingLabel = findings.length === 1 ? 'finding' : 'findings';
    emitActivityError(
      podId,
      `Pre-push security scan blocked: ${findings.length} ${findingLabel}.`,
      false,
    );
    const visibleFindings = findings.slice(0, SECURITY_SCAN_FINDING_LOG_LIMIT);
    for (const [index, finding] of visibleFindings.entries()) {
      const rule = sanitizeSecurityScanLogValue(finding.ruleId, 'unknown');
      const file = sanitizeSecurityScanLogValue(finding.file, 'unknown');
      const location = finding.line ? `${file}:${finding.line}` : file;
      emitActivityError(
        podId,
        `Security finding ${index + 1}/${findings.length}: severity=${finding.severity} ` +
          `detector=${finding.detector} rule=${rule} location=${location}`,
        false,
      );
    }

    const omitted = findings.length - visibleFindings.length;
    if (omitted > 0) {
      const omittedSummary = `${omitted} additional security ${
        omitted === 1 ? 'finding was' : 'findings were'
      } omitted from logs; inspect the security evidence for the complete result.`;
      emitActivityError(podId, omittedSummary, false);
    }
  }
  return { emitBlockingSecurityScanFindings };
}
