import type { AgentEvent, Pod } from '@autopod/shared';
import type { JSX } from 'react';
import { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { ActionBar } from '../components/ActionBar.js';
import { ActivityList } from '../components/ActivityList.js';
import { DispatchPreflightPanel } from '../components/DispatchPreflightPanel.js';
import { EscalationCard } from '../components/EscalationCard.js';
import { ResearchReports } from '../components/ResearchReports.js';
import { SkipValidationToggle } from '../components/SkipValidationToggle.js';
import { StatusChip } from '../components/StatusChip.js';
import { TaskExecutionPanel } from '../components/TaskExecutionPanel.js';
import { TaskMarkdownCards } from '../components/TaskMarkdownCards.js';
import { TaskRetryPanel } from '../components/TaskRetryPanel.js';
import { type StoredValidation, ValidationSummary } from '../components/ValidationSummary.js';
import { ApiError, AuthRequiredError, apiFetch } from '../lib/api.js';
import { withOccurrenceKeys } from '../lib/occurrence-keys.js';
import { progressDetail, progressLabel, taskTitle } from '../lib/pod-display.js';
import { ACTIVITY_LIMIT, usePodsStore } from '../store/pods.js';

export function PodDetail(): JSX.Element {
  const { id = '' } = useParams<{ id: string }>();
  const pod = usePodsStore((s) => s.pods.find((p) => p.id === id));
  const activity = usePodsStore((s) => s.activity[id]) ?? [];
  const upsertPod = usePodsStore((s) => s.upsertPod);
  const trackActivity = usePodsStore((s) => s.trackActivity);
  const untrackActivity = usePodsStore((s) => s.untrackActivity);

  const [error, setError] = useState<string | null>(null);
  const [validationHistory, setValidationHistory] = useState<StoredValidation[]>([]);

  // Fetch the pod when it's not already in the store (deep-link case) so a
  // subsequent navigate-back shows it in the landing list.
  useEffect(() => {
    if (!id) return undefined;

    let cancelled = false;
    if (!pod) {
      apiFetch<Pod>(`/pods/${id}`)
        .then((p) => {
          if (!cancelled) upsertPod(p);
        })
        .catch((err) => {
          if (cancelled || err instanceof AuthRequiredError) return;
          if (err instanceof ApiError) setError(err.message);
        });
    }

    return () => {
      cancelled = true;
    };
  }, [id, pod, upsertPod]);

  // Seed replayable detail data when the selected pod changes.
  useEffect(() => {
    if (!id) return undefined;

    let cancelled = false;
    setValidationHistory([]);

    apiFetch<AgentEvent[]>(`/pods/${id}/events?limit=${ACTIVITY_LIMIT}`)
      .then((events) => {
        if (!cancelled) trackActivity(id, events);
      })
      .catch(() => trackActivity(id, []));

    apiFetch<StoredValidation[]>(`/pods/${id}/validations`)
      .then((history) => {
        if (!cancelled) setValidationHistory(history);
      })
      .catch(() => {
        if (!cancelled) setValidationHistory([]);
      });

    return () => {
      cancelled = true;
      untrackActivity(id);
    };
  }, [id, trackActivity, untrackActivity]);

  if (error) {
    return (
      <main>
        <BackLink />
        <div className="error">{error}</div>
      </main>
    );
  }

  if (!pod) {
    return (
      <main>
        <BackLink />
        <p className="muted">Loading…</p>
      </main>
    );
  }

  const data = pod;
  const deferredChecks =
    data.taskSummary?.deferredChecks ?? data.researchFindings?.summary.deferredChecks ?? [];
  const recoveryNote = data.lastRecoveryTrigger ? data.lastCorrectionMessage : null;
  const recoveryReason =
    data.status === 'merge_pending'
      ? data.mergeBlockReason
      : ['running', 'paused', 'failed', 'validated', 'research_ready', 'review_required'].includes(
            data.status,
          )
        ? (data.failureReason ?? data.mergeBlockReason)
        : null;

  return (
    <main>
      <BackLink />
      <header className="detail-header">
        <div className="detail-id">{data.id}</div>
        <StatusChip status={data.status} />
      </header>
      <h1 className="detail-title">{taskTitle(data.task)}</h1>
      <p className="muted detail-meta">
        {data.profileName} · {data.runtime} · {data.model}
      </p>

      {recoveryReason || recoveryNote ? (
        <section className="info-panel" aria-label="Recovery details">
          <h2>Recovery details</h2>
          {recoveryReason && <p>{recoveryReason}</p>}
          {recoveryNote && recoveryNote !== recoveryReason && <p>{recoveryNote}</p>}
        </section>
      ) : null}
      {data.recordDiagnostics?.length ? (
        <section role="alert" className="error">
          Saved evidence unavailable:{' '}
          {data.recordDiagnostics.map((d) => `${d.field} (${d.code})`).join(', ')}. Resolve the
          record before relying on it for an action.
        </section>
      ) : null}
      {data.finalization?.agentSettledAt ? (
        <section className="info-panel">
          <h2>Worker settlement</h2>
          <p>
            Agent settled at {data.finalization.agentSettledAt}. Source preservation:{' '}
            {data.finalization.sourcePreservedAt ?? 'not verified'}.
          </p>
          {data.finalization.pendingDecisionId ? (
            <p>
              Human decision remains unanswered. Reply to the pending question before continuation.
            </p>
          ) : (
            <p>Next stage: {data.finalization.phase}.</p>
          )}
        </section>
      ) : null}
      <DispatchPreflightPanel pod={pod} />
      {pod.options.output !== 'artifact' ? (
        <TaskRetryPanel podId={pod.id} revision={pod.updatedAt} status={pod.status} />
      ) : null}
      {pod.executionTarget === 'sandbox' && (
        <TaskRetryPanel
          podId={pod.id}
          revision={pod.updatedAt}
          status={pod.status}
          stage="sandbox_startup"
        />
      )}
      {pod.runtime === 'codex' && (
        <TaskRetryPanel
          podId={pod.id}
          revision={pod.updatedAt}
          status={pod.status}
          stage="codex_interruption"
        />
      )}
      <TaskRetryPanel podId={pod.id} revision={pod.updatedAt} status={pod.status} stage="worker" />
      <TaskExecutionPanel
        podId={data.id}
        revision={`${data.status}:${data.inputTokens}:${data.outputTokens}:${data.validationAttempts}`}
      />
      <ProgressPlan pod={data} />

      {data.pendingEscalation ? (
        <EscalationCard
          key={data.pendingEscalation.id}
          podId={data.id}
          escalation={data.pendingEscalation}
        />
      ) : null}

      {data.completionPolicy === 'accept-findings' ? (
        <section className="info-panel">
          <h2>{data.status === 'complete' ? 'Accepted findings' : 'Research findings'}</h2>
          <p>Acceptance acknowledges receipt, not a fix or permission to implement or publish.</p>
          <p>Not required for this research task: native validation.</p>
          <p>{data.researchFindings?.summary.actualSummary ?? data.taskSummary?.actualSummary}</p>
          {data.researchFindings?.acceptance ? (
            <p>
              Accepted by{' '}
              {data.researchFindings.acceptance.actor.type === 'human'
                ? (data.researchFindings.acceptance.actor.displayName ??
                  data.researchFindings.acceptance.actor.userId)
                : data.researchFindings.acceptance.actor.type}{' '}
              at {data.researchFindings.acceptance.acceptedAt}
            </p>
          ) : null}
          {data.researchFindings ? (
            <ResearchReports podId={data.id} findings={data.researchFindings} />
          ) : null}
        </section>
      ) : (
        <ValidationSummary
          budget={{ used: data.validationAttempts, max: data.maxValidationAttempts }}
          result={data.lastValidationResult}
          history={validationHistory}
        />
      )}

      {deferredChecks.length > 0 ? (
        <section className="info-panel" aria-label="Deferred verification">
          <h2>Deferred verification</h2>
          <p>
            Worker-reported NOT-RUN context, not a pass, waiver or repair receipt. Required gates
            still apply independently; historical reports are retained.
          </p>
          <ul>
            {deferredChecks.map((check) => (
              <li key={check.id}>
                NOT-RUN [{check.id}]: {check.check} — {check.reason}. Expected executor:{' '}
                {check.expectedExecutor}. Reported lifecycle: {check.lifecycleGeneration}.
                {check.requiredFactId ? ` Required fact: ${check.requiredFactId}.` : ''}
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <ActionBar pod={data} />

      {data.completionPolicy !== 'accept-findings' ? <SkipValidationToggle pod={data} /> : null}

      <TaskMarkdownCards markdown={data.task} />

      <section className="activity-section">
        <h2>Recent activity</h2>
        <ActivityList events={activity} />
      </section>
    </main>
  );
}

function ProgressPlan({ pod }: { pod: Pod }): JSX.Element | null {
  const progress = progressLabel(pod);
  const detail = progressDetail(pod);
  const hasPlan = Boolean(pod.plan);
  if (!progress && !hasPlan) return null;

  return (
    <section className="info-panel">
      {progress ? (
        <div className="info-block">
          <div className="info-header">
            <div className="info-kicker">Progress</div>
            <span className="info-count">
              {pod.progress?.currentPhase ?? 0} of {Math.max(pod.progress?.totalPhases ?? 1, 1)}
            </span>
          </div>
          <div className="progress-track" aria-hidden="true">
            <div className="progress-fill" style={{ width: progressWidth(pod) }} />
          </div>
          <div className="info-title">{progress}</div>
          {detail ? <div className="info-copy">{detail}</div> : null}
        </div>
      ) : null}
      {pod.plan ? (
        <div className="info-block">
          <div className="info-kicker">Plan</div>
          <div className="info-title">{pod.plan.summary}</div>
          {pod.plan.steps.length > 0 ? (
            <ol className="plan-steps">
              {withOccurrenceKeys(pod.plan.steps, String).map(({ item: step, key }) => (
                <li key={key}>{step.replace(/^\d+\.\s*/, '')}</li>
              ))}
            </ol>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

function progressWidth(pod: Pod): string {
  const total = Math.max(pod.progress?.totalPhases ?? 1, 1);
  const current = Math.min(Math.max(pod.progress?.currentPhase ?? 0, 0), total);
  return `${Math.round((current / total) * 100)}%`;
}

function BackLink(): JSX.Element {
  return (
    <Link to="/" className="back-link">
      ← Back
    </Link>
  );
}
