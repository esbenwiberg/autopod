import type {
  DependencyAuditFinding,
  DependencyAuditResult,
  DependencyAuditSeverity,
} from '@autopod/shared';
import type { ExecResult } from '../interfaces/container-manager.js';

export const npmAuditOutputLimit = 2 * 1024 * 1024;
const severities = ['info', 'low', 'moderate', 'high', 'critical'] as const;
const packageName = /^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+$/i;

export function incompleteDependencyAudit(
  failOn: DependencyAuditResult['failOn'] = 'never',
): DependencyAuditResult {
  return { status: 'incomplete', failOn, thresholdFailed: false, totalFindings: 0, findings: [] };
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function severityOf(value: unknown): DependencyAuditSeverity | undefined {
  return severities.find((severity) => severity === value);
}

function advisoryId(value: unknown): string | undefined {
  const advisory = record(value);
  if (!advisory) return undefined;
  const ghsa =
    typeof advisory.url === 'string'
      ? /^https:\/\/github\.com\/advisories\/(GHSA-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4})$/i.exec(
          advisory.url,
        )?.[1]
      : undefined;
  if (ghsa) return ghsa;
  return typeof advisory.source === 'number' &&
    Number.isSafeInteger(advisory.source) &&
    advisory.source > 0
    ? `npm:${advisory.source}`
    : undefined;
}

/** npm audit report v2 (npm 7+). Error documents and inconsistent counts are incomplete. */
export function parseNpmDependencyAudit(
  result: ExecResult,
  failOn: DependencyAuditResult['failOn'],
): DependencyAuditResult {
  const incomplete = incompleteDependencyAudit(failOn);
  if (![0, 1].includes(result.exitCode) || Buffer.byteLength(result.stdout) > npmAuditOutputLimit)
    return incomplete;

  let report: Record<string, unknown> | undefined;
  try {
    report = record(JSON.parse(result.stdout));
  } catch {
    return incomplete;
  }
  if (report?.auditReportVersion !== 2 || 'error' in report) return incomplete;
  const packages = record(report.vulnerabilities);
  const totals = record(record(report.metadata)?.vulnerabilities);
  if (!packages || !totals) return incomplete;

  const findings: DependencyAuditFinding[] = [];
  const counts = { info: 0, low: 0, moderate: 0, high: 0, critical: 0 };
  for (const [name, raw] of Object.entries(packages)) {
    const vulnerability = record(raw);
    const severity = severityOf(vulnerability?.severity);
    if (
      !vulnerability ||
      vulnerability.name !== name ||
      !severity ||
      !Array.isArray(vulnerability.via)
    )
      return incomplete;
    counts[severity]++;
    const advisories = new Set<string>();
    for (const via of vulnerability.via) {
      const id = advisoryId(via);
      if (id) advisories.add(id);
      if (advisories.size === 10) break;
    }
    const fix = vulnerability.fixAvailable;
    const fixTarget = record(fix);
    const fixAvailable =
      fix === true ||
      (typeof fixTarget?.name === 'string' && typeof fixTarget.version === 'string');
    findings.push({
      package: name.length <= 214 && packageName.test(name) ? name : '(invalid package name)',
      severity,
      advisories: [...advisories],
      fix: fixAvailable ? 'available' : fix === false ? 'none_reported' : 'unknown',
    });
  }
  if (
    totals.total !== findings.length ||
    severities.some((severity) => totals[severity] !== counts[severity]) ||
    (result.exitCode === 1 && findings.length === 0)
  )
    return incomplete;

  const severityRank = (severity: DependencyAuditSeverity) => severities.indexOf(severity);
  findings.sort((a, b) => severityRank(b.severity) - severityRank(a.severity));
  const highestSeverity = findings[0]?.severity;
  return {
    status: highestSeverity ? 'findings' : 'clean',
    failOn,
    thresholdFailed:
      failOn !== 'never' &&
      highestSeverity !== undefined &&
      severityRank(highestSeverity) >= severityRank(failOn),
    ...(highestSeverity && { highestSeverity }),
    totalFindings: findings.length,
    findings: findings.slice(0, 50),
  };
}
