# Reviewer admission accounting diagnostics

`ReviewerRunRepository.reserve()` checks admission before inserting a reviewer run.
A refusal can therefore exist with no reviewer run to reconcile. Inspect the task's
current accounting and budget; an earlier launch cap may have since been raised or
removed. For example, a finite hard 120000-token cap with active unknown usage
blocks admission even if the recorded total is below 120000. Removing that cap
changes future admission, not the historical reason for the refusal.

| Condition | Result and operator action |
| --- | --- |
| Active, uncertain/unreconciled, or uncleaned reviewer | `REVIEWER_RECONCILIATION_REQUIRED`: inspect reviewer runs; wait for active work to finish, confirm cleanup, and reconcile uncertain reviewer usage. This guard applies to hard, soft and unlimited task budgets. |
| Completed Azure reviewer with measured usage and unconfirmed cleanup | During the in-progress final Review, Autopod makes one bounded exact sandbox read if this is the sole reviewer hold for the same pod, lifecycle and launch. An exact Azure sandbox-not-found response confirms cleanup. The pending Review then uses ordinary admission, including all budget limits. |
| Finite hard task cap, incomplete accounting | `REVIEWER_RECONCILIATION_REQUIRED`: reports the ledger's accounting reason, effective hard limit, recorded tokens and unknown final usage. Wait for active execution to settle and refresh accounting; unresolved execution/phase telemetry requires reconciliation. No new reviewer was started. |
| Task budget source unavailable | `REVIEWER_RECONCILIATION_REQUIRED`: reports the missing source; restore task budget provenance and refresh accounting. A missing budget source is not proof of an explicitly unlimited budget. |
| Finite hard task cap, complete recorded total below cap | Admitted, subject to reviewer guards/cap. Future provider spend is not reserved by this check. |
| Finite hard task cap reached | `REVIEWER_BUDGET_EXHAUSTED`: reports the effective task limit and recorded total. Inspect usage; any increase requires an explicit operator decision. |
| Soft task cap or explicit unlimited budget | Incomplete task usage alone does not block admission; pending reviewer and reviewer-cap guards still apply. Soft task-cap exhaustion is advisory. |
| Reviewer cap reached | `REVIEWER_BUDGET_EXHAUSTED`: reports the reviewer limit and recorded reviewer total separately from the task limit. Inspect reviewer usage and explicitly revise its budget before retrying. |

Browser-script generation has a finite five-minute reviewer deadline, including isolated
reviewer allocation and preflight, separate from the MCP browser execution deadline.
A timed-out generation is not an executed browser check or a review pass. Confirmed
reviewer cleanup does not prove measured usage: an uncertain run still blocks later
reviewers until its owning reconciliation control records measured usage or an explicit
operator acceptance of unknown spend. Never substitute zero tokens for unavailable usage,
remove the reviewer cap, or treat reconciliation as acceptance of the application.

Use `ap reviewer-runs POD` to see the action for each blocked reviewer. Wait if
it is still active or its cleanup is in progress. For a terminal run with
unconfirmed cleanup and an exact resource ID, reconciliation first attempts
cleanup of that reviewer resource. For an observed Azure create, Autopod records intent
immediately before send and persists the returned ID before polling readiness. A deadline
before send fences creation. After acceptance, cleanup uses the exact ID; late readiness
cannot trigger a second delete. If the ID arrives only after the deadline, refresh the
run and use its reconciliation control. No reviewer inference is replayed.
If allocation may have been attempted but
the resource ID is missing, neither startup recovery nor reconciliation can
confirm cleanup on the current adapter. Retain the run; an absent ID is not a
negative inventory. The optional operation diagnostic records the failing
stage and model-dispatch evidence for that run, not the current cleanup state.

The final Review check reads only the recorded sandbox ID. A generic 404, a
list omission, a timeout or transport failure leaves cleanup unconfirmed.
Review stays required, with the exact run and sandbox in the hold guidance.
This check issues no DELETE, starts no reviewer, and replays no completed
validation phases. It changes only cleanup evidence. Pre-submit, advisor and
memory requests and already parked tasks do not invoke this check. A typed
cleanup exception is retained on the exact run with safe cause fields. If an
earlier operation failed, its cause stays in place alongside the cleanup cause.

For local Docker reviews, bridge creation precedes container allocation. A missing network while its create is outstanding (or its settlement is unknown) is not proof of cleanup. Inspect the run again; do not reconcile on the strength of a generic 404. A definitive subnet refusal with verified absence is a capacity failure, not a cleanup or review verdict.

If a managed Docker bridge DELETE times out, Autopod makes one bounded read of
the full network ID captured before the DELETE. Only the same Docker engine's
exact network-not-found response confirms removal; there is no second DELETE.
The reviewer still requires settled bridge creation and confirmed container
cleanup. If bridge removal remains unconfirmed, the run's safe cause is
`DOCKER_NETWORK_REMOVE_TIMEOUT`; measured usage is retained and later review
stays blocked. This does not change already parked review runs.

For an uncertain run with supported cleanup reconciliation, use its exact run ID and give both token counts
if independently known; supplying only a reason explicitly accepts unknown
usage. Reconciliation never starts or replays inference. If its response is
lost, inspect the run again rather than repeating the write.

For saved-source checks-only recovery, `ap retained-continuation POD --json`
is a separate read-only eligibility inspection. A reconciled reviewer record
is neither a review verdict nor source proof and does not admit fresh checks.
If the required selection evidence is absent, keep the source and original
resource held; do not substitute Resume, Rework, or approval.

The existing error codes and 409 status remain unchanged. A task accounting
refusal does not instruct the operator to reconcile a previous reviewer. Reviewer
reconciliation only applies to an actual reviewer record, and never proves an
unsettled coding/runtime invocation exited.

## Diagnosing late Docker timeouts

Compare the daemon's structured warnings for the same time window.

- `docker-bounds` reports the configured `timeoutMs`, elapsed time from
  starting the wait (`elapsedMs`) and how late its timer ran (`timerLateMs`).
- `daemon-event-loop` reports a one-second timer that ran at least two seconds
  late. It records elapsed time, event loop active and idle time, process CPU
  time and, where available, main-thread CPU time. All values are milliseconds
  over the same sample interval. Multiple threads can use more process CPU
  time than elapsed time.

A late timer can include time spent waiting for the daemon to run. High
main-thread CPU during that interval warrants profiling the daemon. Low
thread CPU can also reflect a synchronous wait or host scheduling delay.
Check host scheduling and independent Docker response times. These readings
alone cannot identify a blocking callback or establish cleanup. They do
not change the timeout, sleep detection or recovery decisions.

## Validation operation evidence

`ReviewerRunRepository.reserve()` raises `ReviewerBudgetAdmissionError` only at the
two measured-cap checks inside the reservation transaction, before `INSERT`, any
reviewer allocation, or model dispatch. The error carries `scope` (`reviewer` or
`task`), `limit`, `recordedTokens` and, when supplied by the isolated executor, the
exact reservation `requestId` and `ordinal`. This pair identifies a candidate within
one reviewer request, not a reviewer-run ID. Never synthesize missing identity or
create a reviewer run to record a refused reservation. If both ceilings bind, the
reviewer-cap check comes first; it does not certify task headroom. Unknown usage,
active reviewers, provider allocation failures and matching provider text are not
this evidence.

The local engine's internal `onReviewerBudgetRefused` callback forwards the typed
cause for the current review invocation. A council forwards its first observed
refusal only; a skipped sibling never supplies proof of a separate reservation.
This proves non-admission for that reservation, not the whole review phase or the
cleanup, usage or termination of any other process. For example, an earlier route
in the same request may already have incurred measured spend. Operation evidence
and current custody must stay separate; the callback grants no replay permission.

A broad refusal keeps the exact historical Review message consumed by the existing
Desktop allowance UI and stores a failed gate with no verdict. In a council, the
report names the blocked operation; completed axes, prior findings and measured
usage remain evidence, never a pass or grounds for automatic correction. Unstarted
axes are unavailable with zero attempts and skipped progress. Already invoked axes
settle normally, but queued work and later synthesis/closure do not dispatch after
a known refusal. A refused independent second opinion leaves the primary finding
ledger intact and records why adjudication is incomplete.

The validation result uses nonretryable `REVIEW_UNAVAILABLE`, not an automatic
review or full-check replay. The existing task-wide retry ledger may still record
a review-only infrastructure hold as `transient` for normal **explicit** checks
admission and backoff. That label is not replay authority. Neither the recorded
refusal nor an allowance increase authorizes Resume, a correction turn, or a
validation waiver; source, settlement and the existing retry guards still apply.

## Explicit finite reviewer allowance increases

For an ordinary settled native task, open **Pod Detail → Validation → Current** in a
compatible desktop app. The reviewer token limit shows recorded usage and the
effective cap, separate from the task token limit under Work. The current allowance
is not shown on historical attempts; their Review detail retains the recorded reason
if the reviewer could not start.

Choose **Increase reviewer limit…**, enter a finite ceiling above both the
current cap and recorded usage, give a reason, and acknowledge retained usage.
Confirming the increase does not restart validation. Check the refreshed allowance
and use the separate retry control if eligible. If the desktop or daemon does not
support the control, inspect or revise the allowance using the CLI against a
supporting daemon:

```sh
ap reviewer-budget POD --json
ap reviewer-budget POD --apply --limit 150000 \
  --request-id OWNER_DECISION_ID --generation EXACT_GENERATION \
  --expected-limit EXACT_CURRENT_LIMIT --evidence-hash EXACT_INSPECTION_HASH \
  --reason 'Owner approved additional reviewer allowance; retain all usage' \
  --ack-usage-retained --json
```

This is an explicit spending decision, not `ap budget` (the whole-task limit),
reviewer usage reconciliation, retry authorization or a review pass. It changes
only an append-only per-pod allowance record. Frozen configuration, presets, all
measured tokens and prior failures remain untouched. For example, 106959 recorded
under a 100000 original ceiling remains 106959 after an approved 150000 ceiling;
the known headroom is 43041. The next admitted reviewer records the exact approval
ID. Each immutable receipt retains the exact approved reviewer-ledger snapshot
and its independently recomputable evidence hash, even if later native accounting
changes a run. Inspection exposes that evidence before approval. Unknown usage is
never zeroed or backfilled. Once a top-up is approved, database fences prevent
reducing/clearing known token amounts or deleting/moving those runs; additional
measured usage can still increase them. The actual reservation route must exactly
match the approved frozen reviewer route to consume the increased allowance.
Every reservation rechecks native measured usage: a new unknown/accepted-unknown
or operator-reported run holds consumption of the increased ceiling even though
the immutable grant remains. This never turns unavailable tokens into zero.

`GET/POST /pods/:podId/reviewer-budget` is operator-only. Apply binds actor,
request ID, exact generation, current finite ceiling and reviewer-ledger evidence.
It refuses stale/decreased/nonfinite values, archived or nonordinary tasks,
unknown review amounts, active/unclean reviewers and unsettled worker/validation
accounting. Exact replay returns the original immutable receipt; changing its
content or authority refuses. Unsupported old daemons fail closed with no fallback
to task-budget changes, preset edits or resets. Approval stays within the same
original launch/reviewer policy and never transfers to another pod or route.

The ceiling retains existing admission semantics: recorded cumulative use at or
above it prevents another review. It does not reserve provider spend, interrupt a
review in flight or guarantee its final token count/bill. Hard whole-task limits
and all execution/source/infrastructure/retry holds remain independently enforced.
An explicit Resume or owning recovery selection is separate; a budget increase
never starts a model or resolves an infrastructure report automatically. Existing
unknown-usage acceptance remains available through reviewer-runs reconciliation,
but this finite top-up path requires native measured reviewer counters. Known
operator-reported amounts remain known (not zero or unknown), with their provenance
retained, but do not authorize this native-measurement-only path.
