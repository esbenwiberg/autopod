import type { ScanFinding, TaskSummary, ValidationResult, ValidationWaiver } from '@autopod/shared';
import type { PrNarrative } from './pr-description-generator.js';

export interface ScreenshotRef {
  /** Page path (e.g. '/', '/about') */
  pagePath: string;
  /** Full URL to the screenshot image (GitHub raw URL) */
  imageUrl: string;
}

export interface PrBodyConfig {
  task: string;
  podId: string;
  profileName: string;
  validationResult: ValidationResult | null;
  validationWaiver?: ValidationWaiver | null;
  filesChanged: number;
  linesAdded: number;
  linesRemoved: number;
  previewUrl: string | null;
  /** Screenshot references for embedding in the PR body */
  screenshots?: ScreenshotRef[];
  /** Agent-reported task summary (what was done + how + deviations from plan) */
  taskSummary?: TaskSummary;
  /**
   * Whether to embed screenshots as inline images (`![](url)`).
   * Set to false for platforms that don't render external images (e.g. Azure DevOps).
   * Defaults to true.
   */
  inlineImages?: boolean;
  /** Series-level description (from context.md). When set, replaces task in the "Why" section. */
  seriesDescription?: string;
  /** Human-readable series name. Used with seriesDescription to build the PR title. */
  seriesName?: string;
  /** Security scan findings to render as a Security Notice section. */
  securityFindings?: ScanFinding[];
  /**
   * LLM-generated narrative sections. When provided, overrides the template-based Why/What/How
   * derived from task and taskSummary. reviewFocus adds a "Review Focus" section.
   */
  narrative?: PrNarrative;
  /**
   * When set, the narrative was actually a template fallback (the daemon-side LLM call
   * failed). Surface that as a footer note so reviewers know the body wasn't AI-generated
   * and the user has a bisect aid for the fallback reason.
   */
  narrativeFallback?: { reason: string; detail?: string };
  /**
   * Maximum character budget for the rendered body. When set, lower-priority sections are
   * dropped (rather than truncated mid-sentence) until the body fits within the budget.
   * Drop order: screenshots → previewUrl → deviations table → AI review details block.
   * Deferred verification warnings are retained; impossibly small budgets fail explicitly.
   */
  budgetChars?: number;
}

/**
 * Escape agent-supplied text before embedding it in a GitHub/ADO PR body.
 *
 * Prevents the agent from injecting markdown that could mislead reviewers:
 *   - @mentions that notify teams (e.g. `@security-team`)
 *   - link syntax that could redirect reviewers ([legit text](evil-url))
 *   - HTML tags that some renderers pass through (<script>, <img ...>)
 *   - Backtick/pipe/underscore/asterisk that break table or code formatting
 *   - Heading markers that would create unexpected structure
 *
 * This is intentionally narrow: it escapes inline injection vectors without
 * stripping all markdown (we still want the agent's prose to render naturally).
 */
export function escapeMd(text: string): string {
  return (
    text
      // @ mentions: neutralise with a zero-width space after the @
      .replace(/@([A-Za-z0-9_-])/g, '@​$1')
      // HTML tags
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      // Link syntax [text](url) — escape the bracket pair
      .replace(/\[([^\]]*)\]\(([^)]*)\)/g, '\\[$1\\]($2)')
      // Pipe character breaks table cells
      .replace(/\|/g, '\\|')
      // Backtick (inline code injection)
      .replace(/`/g, '\\`')
  );
}

/** Maximum length of a template-fallback PR title, matching the LLM title limit. */
const MAX_FALLBACK_PR_TITLE_LENGTH = 72;
const EMPTY_FALLBACK_PR_TITLE = 'Autopod changes';

interface PrTitleSource {
  /** Task brief (or promoted-pod handoff instructions). Often raw Markdown. */
  task: string;
  /** Spec contract `title`, when the pod launched with a contract. */
  contractTitle?: string | null;
  /** Brief frontmatter title recorded at launch (`work.briefTitle`). */
  briefTitle?: string | null;
  seriesName?: string | null;
  seriesDescription?: string | null;
}

/**
 * Deterministic template-fallback PR title, used when the daemon-side LLM title
 * generator is unavailable or fails.
 *
 * Prefers explicit titles (contract `title`, then brief title, then the series
 * name for series PRs) over text derived from the brief. Brief text is reduced
 * to its frontmatter `title` or first paragraph with leading Markdown syntax
 * removed. Never invents a conventional-commit type prefix and truncates at a
 * word boundary to {@link MAX_FALLBACK_PR_TITLE_LENGTH} characters.
 */
export function buildPrTitle(source: PrTitleSource): string {
  const explicit = [source.contractTitle, source.briefTitle]
    .map((title) => cleanTitleLine(title ?? ''))
    .find((title) => title.length > 0);
  const series =
    source.seriesDescription && source.seriesName
      ? cleanTitleLine(source.seriesName.replace(/[-_]/g, ' '))
      : '';
  const title = explicit || series || titleFromBrief(source.task);
  return truncateTitle(title || EMPTY_FALLBACK_PR_TITLE, MAX_FALLBACK_PR_TITLE_LENGTH);
}

function titleFromBrief(task: string): string {
  let lines = task.replace(/\r\n?/g, '\n').split('\n');

  // YAML frontmatter: use its `title` when present, otherwise skip the block.
  const firstContent = lines.findIndex((line) => line.trim() !== '');
  if (firstContent >= 0 && lines[firstContent]?.trim() === '---') {
    const close = lines.findIndex((line, i) => i > firstContent && line.trim() === '---');
    if (close > firstContent) {
      for (const line of lines.slice(firstContent + 1, close)) {
        const match = /^title\s*:\s*(.+)$/i.exec(line.trim());
        const value = match?.[1] ? cleanTitleLine(match[1].replace(/^(['"])(.*)\1$/, '$2')) : '';
        if (value) return value;
      }
      lines = lines.slice(close + 1);
    }
  }

  // First paragraph with content; a heading is a paragraph of its own and a
  // new block (heading, list item, quote, fence, rule) ends the paragraph.
  const paragraph: string[] = [];
  for (const line of lines) {
    const cleaned = cleanTitleLine(line);
    if (paragraph.length === 0) {
      if (!cleaned) continue;
      paragraph.push(cleaned);
      if (/^\s{0,3}#{1,6}(\s|$)/.test(line)) break;
      continue;
    }
    if (!cleaned || /^\s*(#{1,6}\s|>|[-*+]\s|\d+[.)]\s|```|~~~)/.test(line)) break;
    paragraph.push(cleaned);
  }
  return paragraph.join(' ');
}

/** Strip block-level and inline Markdown syntax from a single line. */
function cleanTitleLine(line: string): string {
  let text = line.trim();
  if (/^([-*_=~`])\1{2,}$/.test(text.replace(/\s/g, ''))) return ''; // rules, fences, setext
  let previous: string;
  do {
    previous = text;
    text = text
      .replace(/^#{1,6}(?=\s|$)/, '') // ATX heading marker
      .replace(/^>+/, '') // blockquote
      .replace(/^[-*+](?=\s)/, '') // bullet
      .replace(/^\d+[.)](?=\s)/, '') // ordered list
      .replace(/^\[[ xX]\](?=\s)/, '') // task checkbox
      .trim();
  } while (text !== previous);
  return text
    .replace(/\s+#+$/, '') // closing ATX hashes
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1') // links / images -> text
    .replace(/`+/g, '') // inline code
    .replace(/(\*\*|__)(.+?)\1/g, '$2') // strong
    .replace(/(^|[\s(])([*_])(\S(?:.*?\S)?)\2(?=[\s).,:;!?]|$)/g, '$1$3') // emphasis
    .replace(/~~(.+?)~~/g, '$1') // strikethrough
    .replace(/\s+/g, ' ')
    .trim();
}

function truncateTitle(title: string, max: number): string {
  if (title.length <= max) return title;
  const limit = max - 1; // room for the ellipsis
  const slice = title.slice(0, limit + 1);
  const boundary = slice.lastIndexOf(' ');
  const cut = boundary >= limit / 2 ? slice.slice(0, boundary) : title.slice(0, limit);
  return `${cut.replace(/[\s,;:—–-]+$/, '')}…`;
}

export function buildPrBody(config: PrBodyConfig): string {
  const {
    task,
    podId,
    profileName,
    validationResult,
    validationWaiver,
    filesChanged,
    linesAdded,
    linesRemoved,
    previewUrl,
    taskSummary,
    inlineImages = true,
    seriesDescription,
    narrative,
    budgetChars,
  } = config;

  // Resolve narrative sources — LLM-generated narrative wins over template fallbacks
  const whyText = narrative ? narrative.why : (seriesDescription ?? task);
  const whatText = narrative ? narrative.what : taskSummary?.actualSummary;
  const howText = narrative ? narrative.how : taskSummary?.how;
  const reviewFocus = narrative?.reviewFocus;

  const sections: string[] = [];

  // Retained NOT-RUN context must not disappear behind generated narrative.
  if (taskSummary?.deferredChecks?.length) {
    const checks = taskSummary.deferredChecks.map(
      (check) =>
        `- **NOT-RUN** [${escapeMd(check.id)}] ${escapeMd(check.check)} — ${escapeMd(check.reason)}; expected executor: ${escapeMd(check.expectedExecutor)}; reported lifecycle: ${check.lifecycleGeneration}${check.requiredFactId ? `; required fact: ${escapeMd(check.requiredFactId)}` : ''}`,
    );
    sections.push(
      `## Verification pending\n\nWorker-reported NOT-RUN context, not a pass, waiver or repair receipt. Historical reports are retained; authoritative required gates still apply independently.\n\n${checks.join('\n')}`,
    );
  }

  // ── Narrative: Why / What / How / Review Focus ────────────────────────────

  sections.push(`## Why\n\n${escapeMd(whyText)}`);

  if (whatText) {
    sections.push(`## What\n\n${escapeMd(whatText)}`);
  }

  if (howText) {
    sections.push(`## How\n\n${escapeMd(howText)}`);
  }

  if (reviewFocus && reviewFocus.length > 0) {
    const items = reviewFocus.map((f) => `- ${escapeMd(f)}`).join('\n');
    sections.push(`## Review Focus\n\n${items}`);
  }

  // ── Reviewer sections ─────────────────────────────────────────────────────

  // Concerns: surfaces issues and problematic deviations upfront
  const concernLines: string[] = [];

  const aiIssues = validationResult?.taskReview?.issues ?? [];
  for (const issue of aiIssues) {
    concernLines.push(`- ⚠️ ${escapeMd(issue)}`);
  }

  const deviationsAssessment = validationResult?.taskReview?.deviationsAssessment;
  if (deviationsAssessment) {
    for (const d of deviationsAssessment.disclosedDeviations) {
      if (d.verdict === 'questionable' || d.verdict === 'unjustified') {
        const icon = d.verdict === 'unjustified' ? '❌' : '⚠️';
        concernLines.push(
          `- ${icon} **${escapeMd(d.step)}** (${d.verdict}): ${escapeMd(d.reasoning)}`,
        );
      }
    }
    for (const u of deviationsAssessment.undisclosedDeviations) {
      concernLines.push(`- ⚠️ Undisclosed deviation: ${escapeMd(u)}`);
    }
  }

  if (concernLines.length > 0) {
    sections.push(`## ⚠️ Concerns\n\n${concernLines.join('\n')}`);
  }

  // Review Checklist
  const requirementsCheck = validationResult?.taskReview?.requirementsCheck;
  if (requirementsCheck && requirementsCheck.length > 0) {
    const checklistLines = requirementsCheck.map((req) => {
      const check = req.met ? '[x]' : '[ ]';
      const icon = req.met ? '✅' : '❌';
      const note = req.note ? ` — ${escapeMd(req.note)}` : '';
      return `- ${check} ${icon} ${escapeMd(req.criterion)}${note}`;
    });
    sections.push(`## Review Checklist\n\n${checklistLines.join('\n')}`);
  }

  // Deviations from Plan (table format)
  if (taskSummary && taskSummary.deviations.length > 0) {
    const hasVerdicts = deviationsAssessment && deviationsAssessment.disclosedDeviations.length > 0;

    const verdictMap = new Map<
      string,
      { verdict: 'justified' | 'questionable' | 'unjustified'; reasoning: string }
    >();
    if (deviationsAssessment) {
      for (const d of deviationsAssessment.disclosedDeviations) {
        verdictMap.set(d.step, { verdict: d.verdict, reasoning: d.reasoning });
      }
    }

    const lines: string[] = [];
    if (hasVerdicts) {
      lines.push('| Step | Planned | Actual | Reason | Verdict |');
      lines.push('|------|---------|--------|--------|---------|');
    } else {
      lines.push('| Step | Planned | Actual | Reason |');
      lines.push('|------|---------|--------|--------|');
    }

    for (const d of taskSummary.deviations) {
      if (hasVerdicts) {
        const v = verdictMap.get(d.step);
        const verdictCell = v
          ? `${v.verdict === 'justified' ? '✅' : v.verdict === 'questionable' ? '⚠️' : '❌'} ${v.verdict}`
          : '—';
        lines.push(
          `| ${escapeMd(d.step)} | ${escapeMd(d.planned)} | ${escapeMd(d.actual)} | ${escapeMd(d.reason)} | ${verdictCell} |`,
        );
      } else {
        lines.push(
          `| ${escapeMd(d.step)} | ${escapeMd(d.planned)} | ${escapeMd(d.actual)} | ${escapeMd(d.reason)} |`,
        );
      }
    }

    sections.push(`## Deviations from Plan\n\n${lines.join('\n')}`);
  }

  // ── Automated results ─────────────────────────────────────────────────────

  if (validationWaiver) {
    const waiverActor =
      validationWaiver.actor?.type === 'podsitter'
        ? `Podsitter decision ${validationWaiver.actor.decisionId}`
        : validationWaiver.actor?.type === 'automation'
          ? `automation ${validationWaiver.actor.id}`
          : validationWaiver.actor?.type === 'human'
            ? validationWaiver.actor.displayName || validationWaiver.actor.userId
            : validationWaiver.waivedBy;
    const failedPhases =
      validationWaiver.failedPhases.length > 0
        ? validationWaiver.failedPhases.join(', ')
        : 'unknown';
    const failedFacts =
      validationWaiver.failedFactIds.length > 0
        ? `\n- Failed facts: ${validationWaiver.failedFactIds.map(escapeMd).join(', ')}`
        : '';
    const manual = validationWaiver.manualDelivery;
    const description = manual
      ? `Autopod validation was ${manual.kind === 'skip' ? 'deferred' : 'overridden'} by ${escapeMd(waiverActor)} for saved commit \`${manual.commitSha}\`. This is not a passing result.`
      : `This PR was approved by ${escapeMd(waiverActor)} despite failed validation.`;
    sections.push(`## Validation Waiver

${description}

- Reason: ${escapeMd(validationWaiver.reason)}
- Attempt: ${validationWaiver.attempt ?? (manual ? 'not recorded' : 'unknown')}
- Failed phases: ${escapeMd(failedPhases)}${failedFacts}`);
  }

  if (validationResult) {
    const v = validationResult;
    const suite = v.validationSuite ?? 'full';
    const icon = (status: string) => (status === 'pass' ? '✅' : '❌');

    const tableLines: string[] = [];
    tableLines.push('| Phase | Status |');
    tableLines.push('|-------|--------|');
    tableLines.push(`| Build | ${icon(v.smoke.build.status)} ${v.smoke.build.status} |`);
    tableLines.push(`| Health check | ${icon(v.smoke.health.status)} ${v.smoke.health.status} |`);

    if (v.smoke.pages.length > 0) {
      const passed = v.smoke.pages.filter((p: { status: string }) => p.status === 'pass').length;
      const pageStatus = passed === v.smoke.pages.length ? 'pass' : 'fail';
      tableLines.push(
        `| Page validation | ${icon(pageStatus)} ${passed}/${v.smoke.pages.length} pages passed |`,
      );
    }

    if (v.taskReview) {
      tableLines.push(`| AI review | ${icon(v.taskReview.status)} ${v.taskReview.status} |`);
    }

    const overallLine = `\n**Overall: ${icon(v.overall)} ${v.overall}** (attempt ${v.attempt}, ${formatDuration(v.duration)})`;

    let validationSection = `## Validation\n\nAutopod suite: \`${suite}\`\n\n${tableLines.join('\n')}${overallLine}`;

    if (v.taskReview?.reasoning) {
      validationSection += `\n\n<details>\n<summary>AI Review Details</summary>\n\n${v.taskReview.reasoning}\n\n</details>`;
    }

    sections.push(validationSection);
  }

  // ── Security findings (pre-push scan) ─────────────────────────────────────

  if (config.securityFindings && config.securityFindings.length > 0) {
    sections.push(formatSecurityNotice(config.securityFindings));
  }

  // ── Meta ──────────────────────────────────────────────────────────────────

  sections.push(
    `## Stats\n\n\`${filesChanged} files\` · \`+${linesAdded}\` / \`-${linesRemoved}\``,
  );

  if (config.screenshots && config.screenshots.length > 0) {
    const imgs = config.screenshots.map((s) => {
      if (inlineImages) {
        return `### \`${s.pagePath}\`\n![${s.pagePath}](${s.imageUrl})`;
      }
      return `### \`${s.pagePath}\`\n[View screenshot](${s.imageUrl})`;
    });
    sections.push(`## Screenshots\n\n${imgs.join('\n\n')}`);
  }

  if (previewUrl) {
    sections.push(`## Preview\n\n[Open preview](${previewUrl})`);
  }

  if (config.narrativeFallback) {
    const detail = config.narrativeFallback.detail
      ? ` (${escapeMd(config.narrativeFallback.detail.slice(0, 200))})`
      : '';
    sections.push(
      `_Note: PR description generated from template — daemon-side LLM call fell back: \`${escapeMd(config.narrativeFallback.reason)}\`${detail}._`,
    );
  }

  sections.push(
    `---\n🤖 Created by [autopod](https://github.com/esbenwiberg/autopod) · pod \`${podId}\` · profile \`${profileName}\``,
  );

  if (budgetChars) {
    return applyBudget(sections, budgetChars);
  }
  return sections.join('\n\n');
}

/**
 * Drop lower-priority sections (screenshots → preview → deviations → AI review details)
 * until the joined body fits within budgetChars. Sections are dropped whole — no mid-sentence cuts.
 */
function applyBudget(sections: string[], budgetChars: number): string {
  const join = (s: string[]) => s.join('\n\n');

  if (join(sections).length <= budgetChars) return join(sections);

  // Drop order: least informative for a reviewer first
  const dropPrefixes = ['## Screenshots', '## Preview', '## Deviations from Plan'];

  let trimmed = sections;
  for (const prefix of dropPrefixes) {
    const filtered = trimmed.filter((s) => !s.startsWith(prefix));
    if (filtered.length !== trimmed.length) {
      trimmed = filtered;
      if (join(trimmed).length <= budgetChars) return join(trimmed);
    }
  }

  // Strip the <details> block from the Validation section
  trimmed = trimmed.map((s) =>
    s.startsWith('## Validation') ? s.replace(/\n\n<details>[\s\S]*?<\/details>/g, '') : s,
  );
  if (join(trimmed).length <= budgetChars) return join(trimmed);

  // Never truncate away a verification warning or half an entry. Extremely
  // small budgets retain a compact warning or fail explicitly, never overrun.
  const pending = trimmed.find((section) => section.startsWith('## Verification pending'));
  if (pending) {
    const warning =
      pending.length <= budgetChars
        ? pending
        : '## Verification pending\n\nWorker-reported NOT-RUN checks remain in the task summary. This is not a pass, waiver or repair receipt; required gates still apply.';
    if (warning.length > budgetChars) {
      throw new Error('PR body budget too small to retain deferred-verification warning');
    }
    const rest = join(trimmed.filter((section) => section !== pending));
    return (
      warning +
      (budgetChars > warning.length + 2
        ? `\n\n${rest.slice(0, budgetChars - warning.length - 2)}`
        : '')
    );
  }
  // Legacy bodies without deferrals retain their previous budget behavior.
  return join(trimmed).slice(0, budgetChars);
}

function formatDuration(ms: number): string {
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const remainingSeconds = seconds % 60;
  return `${minutes}m ${remainingSeconds}s`;
}

function formatSecurityNotice(findings: ScanFinding[]): string {
  const byDetector = new Map<string, ScanFinding[]>();
  for (const f of findings) {
    const list = byDetector.get(f.detector) ?? [];
    list.push(f);
    byDetector.set(f.detector, list);
  }

  const lines: string[] = [
    '## ⚠️ Security Notice',
    '',
    'Automated pre-push scanning flagged the following content. Reviewers should',
    'verify that no real secrets, PII, or prompt-injection payloads land in the',
    'merged branch.',
  ];

  for (const detector of ['secrets', 'pii', 'injection'] as const) {
    const list = byDetector.get(detector);
    if (!list || list.length === 0) continue;
    lines.push('', `### ${labelFor(detector)}`);
    for (const f of list) {
      const safePath = f.file.replace(/[`*_[\]<>]/g, (c) => `\\${c}`);
      const loc = f.line !== undefined ? `:${f.line}` : '';
      const confidence =
        f.confidence !== undefined ? ` (confidence ${f.confidence.toFixed(2)})` : '';
      const rule = f.ruleId ? ` — ${f.ruleId}` : '';
      lines.push(`- \`${safePath}${loc}\`${confidence}${rule}`);
    }
  }

  return lines.join('\n');
}

function labelFor(detector: 'secrets' | 'pii' | 'injection'): string {
  switch (detector) {
    case 'secrets':
      return 'Potential secrets';
    case 'pii':
      return 'Potential PII';
    case 'injection':
      return 'Potential prompt injection';
  }
}
