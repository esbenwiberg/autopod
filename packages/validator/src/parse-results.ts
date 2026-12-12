import type { PageResult, SmokePage } from '@autopod/shared';

const START_MARKER = '__AUTOPOD_PAGE_RESULTS_START__';
const END_MARKER = '__AUTOPOD_PAGE_RESULTS_END__';

/**
 * Extract PageResult[] JSON from noisy container exec stdout.
 * With a page plan, require one complete runner report in execution order.
 * Raw JSON recovery is only for legacy readers without a plan.
 */
export function parsePageResults(stdout: string, plan?: readonly SmokePage[]): PageResult[] {
  // Try marker-based extraction first
  const startIdx = stdout.indexOf(START_MARKER);
  const endIdx = stdout.indexOf(END_MARKER);

  if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx) {
    const jsonStr = stdout.slice(startIdx + START_MARKER.length, endIdx).trim();
    try {
      const rows: unknown = JSON.parse(jsonStr);
      if (
        plan &&
        (startIdx !== stdout.lastIndexOf(START_MARKER) ||
          endIdx !== stdout.lastIndexOf(END_MARKER) ||
          !Array.isArray(rows) ||
          rows.length !== plan.length ||
          !plan.every((page, index) => matchesPage(rows[index], page)))
      )
        return [];
      return validateResults(rows);
    } catch {
      // Fall through to fallback
    }
  }

  if (plan) return [];

  // Fallback: try to find a JSON array in the output
  const match = stdout.match(/\[[\s\S]*\]/);
  if (match) {
    try {
      return validateResults(JSON.parse(match[0]));
    } catch {
      // Give up
    }
  }

  return [];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// Check raw evidence before legacy coercions (e.g. Boolean("false") is true).
function matchesPage(row: unknown, page: SmokePage): boolean {
  if (
    !isRecord(row) ||
    row.path !== page.path ||
    (row.status !== 'pass' && row.status !== 'fail') ||
    typeof row.screenshotPath !== 'string' ||
    typeof row.loadTime !== 'number' ||
    !Number.isFinite(row.loadTime) ||
    row.loadTime < 0 ||
    !Array.isArray(row.consoleErrors) ||
    !row.consoleErrors.every((error) => typeof error === 'string') ||
    !Array.isArray(row.assertions)
  )
    return false;

  const expected = page.assertions ?? [];
  // Navigation failure can legitimately stop a page before its assertions.
  const passing = row.status === 'pass';
  if (passing && (row.consoleErrors.length || row.assertions.length !== expected.length))
    return false;
  return row.assertions.every((item: unknown, index: number) => {
    const assertion = expected[index];
    return (
      !!assertion &&
      isRecord(item) &&
      item.selector === assertion.selector &&
      item.type === assertion.type &&
      item.expected === assertion.value &&
      typeof item.passed === 'boolean' &&
      (!passing || item.passed)
    );
  });
}

function validateResults(parsed: unknown): PageResult[] {
  if (!Array.isArray(parsed)) return [];

  return parsed.map((item: Record<string, unknown>) => ({
    path: String(item.path ?? ''),
    status: item.status === 'pass' ? 'pass' : 'fail',
    screenshotPath: String(item.screenshotPath ?? ''),
    consoleErrors: Array.isArray(item.consoleErrors) ? item.consoleErrors.map(String) : [],
    assertions: Array.isArray(item.assertions)
      ? item.assertions.map((a: Record<string, unknown>) => ({
          selector: String(a.selector ?? ''),
          type: a.type as 'exists' | 'text_contains' | 'visible' | 'count',
          expected: a.expected != null ? String(a.expected) : undefined,
          actual: a.actual != null ? String(a.actual) : undefined,
          passed: Boolean(a.passed),
        }))
      : [],
    loadTime: Number(item.loadTime ?? 0),
  }));
}
