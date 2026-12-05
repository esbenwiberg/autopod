---
name: fix-pod-failure
description: Find a failed Autopod pod, capture its evidence, classify the failure, trace it to the responsible code or configuration, and deliver a fix proven by a regression test. Use when a pod ends in `failed`, `review_required`, or an unexpected `killed`/`merge_pending`, when the user asks why a pod failed, or when the same failure reason keeps recurring across pods.
---

# /fix-pod-failure

A failed pod is evidence. This skill takes one from "it failed" to a root cause,
a fix in the right place, and proof that the fix works. Most failed pods are not
Autopod defects, so classification comes before any code change.

## Ground rules

- **Diagnosis is read-only.** Every command in steps 1–3 only reads. Do not
  `kick`, `rerun`, `rework`, `resume`, `approve`, `delete`, or `kill` a pod while
  investigating; several of those discard the evidence you need.
- **Recovering the pod is a separate decision.** Fixing the cause and rescuing
  the failed pod are different jobs. Step 7 needs the owner's explicit say-so.
- **Run steps 1–3 from an operator session on a host with an authenticated
  `ap`.** Inside an Autopod worker container there is no host daemon access (see
  the safeguards in `CLAUDE.md`); a worker starts at step 4 from the evidence
  and contract already written into its task, and skips steps 5 and 7.
- **Evidence can contain other repositories' task text, logs and paths.** Keep
  raw captures in the gitignored `investigations/` folder. Quote only the
  minimum needed in commits, PRs and issues, and never copy secrets, tokens or
  personal data.

## 1. Find the failed pods

```bash
ap stats --json                                   # counts per status
ap ls -s failed --since 7d --compact --json       # add --include-archived for archived cards
ap ls -s review_required --compact --json         # checks or delivery stopped for a human
```

One line per pod, with the start of its failure reason:

```bash
ap ls -s failed --compact --json 2>/dev/null | jq -r '.[] |
  [.id, .executionTarget, .runtime, .createdAt[0:10],
   ((.failureReason // "-") | gsub("\n"; " ") | .[0:140])] | @tsv'
```

Group the pods by failure-reason prefix before picking one. The same prefix
across several pods, repositories or runtimes points at Autopod or the host. A
reason seen once, in one repository, usually points at that repository's setup
or the task itself.

Check `investigations/*/bug.md` for the same signature before starting a new
investigation. The folder is gitignored, so it exists only in the checkout where
it was written (normally the primary one), not in a fresh worktree.

## 2. Capture the evidence

Save raw output to `investigations/<slug>/evidence/` so the analysis survives
the pod being recovered or deleted.

| Command | What it answers |
| --- | --- |
| `ap status <id> --json` | The whole record. Start with `failureReason`, `infrastructureFailure`, `lastValidationResult`, `lastCorrectionMessage`, `validationAttempts`, `providerAttempts`, `finalization`, `lifecycleGeneration`, `tokenBudget`. |
| `ap logs <id>` | The agent event stream: what the worker did and said last. Add `--show-reasoning` when the worker's own reasoning matters, `--build` for build output. |
| `ap execution-provenance <id> --json` | Runtime, image, resources, repository preparation and command preflight that actually ran, plus the daemon release that ran the pod (`release.commitSha`). |
| `ap retry-state <id> --json` | Stage admissions and retry authorizations: why a retry did or did not happen. |
| `ap dispatch-preflight <id> --json` | Base freshness and equivalent-work evidence at launch. |
| `ap cost <id> --json` | Token and cost accounting per provider attempt. |
| `ap diff <id>` / `ap files <id>` | What the worker produced, without waking it. |
| `ap disposal <id>` | Cleanup and History/Recovery receipt. |
| `ap health --json` | The daemon release live now, its previous-run record (crash or restart) and Docker network readiness. |

`lastValidationResult` holds one entry per phase (`setup`, `lint`, `sast`,
`smoke`, `test`, `factValidation`, `taskReview`); the first one whose status is
not a pass is where to read. Earlier attempts are at `GET /pods/:podId/validations`.

Record the daemon release that ran the pod (from execution provenance, not the
one live now) and the pod's `startCommitSha`, the target repository commit it
started from. A failure on a release that predates a known fix is not a new bug.

Daemon process logs on the hosted VM are only reachable through
`az vm run-command invoke`; see `/deploy-hosted-daemon` for the access path.

## 3. Classify

Ask one question: **would a correct Autopod have behaved differently?**

Emitters are under `packages/daemon/src/pods/`.

| Failure reason starts with | Emitted by | Usually means | Read |
| --- | --- | --- | --- |
| `Pod setup failed before the agent could finish` | `completion-diagnostics.ts` (`operatorErrorMessage`, phase `setup`) | Provisioning, checkout or repository preparation failed | `docs/repository-preparation.md` |
| `Pod could not start (HOST_NETWORK_CAPACITY)` | same | Host is out of Docker networks | `docs/hosted-daemon-docker-networks.md` |
| `Pod failed while the agent was running` | same, phase `agent` | Runtime stream, provider or accounting error | `docs/codex-usage-accounting.md`, `docs/claude-session-telemetry-recovery.md` |
| `Pod failed during validation` | same, phase `validation` | The validation pipeline itself broke, as opposed to a check failing | `docs/validation-execution-reliability.md`, `docs/validation-recovery.md` |
| `Pod failed while finalizing after the agent run` | same, phase `completion` | Preservation, push or PR delivery failed | `docs/external-delivery-recovery.md`, `docs/merge-operator-recovery.md` |
| `Worker reported an infrastructure blocker` | `pod-bridge-impl.ts`, `completion-human-gate.ts` | The worker called `report_blocker`: a tool, service, feed or credential is missing from its container. The reason includes the worker's claimed responsible system; treat that as a claim to check, not a finding | `docs/actionable-input-and-infrastructure-blockers.md`, `docs/package-feeds.md`, `docs/fresh-validation-setup.md` |
| `Token budget exceeded` | `agent-event-consumption.ts`, handled in `budget-stop.ts` | Task too large for its budget, or the worker looped | `ap cost`, `ap budget` |
| `Task token accounting incomplete` | `task-execution-ledger.ts` | A provider attempt ended without measured usage | `docs/codex-usage-accounting.md` |

The table is a starting point, not a complete list. For any other reason, grep
its fixed prefix under `packages/daemon/src` to find the emitter. A pod from an
older release can carry a reason the current source no longer emits; find it
with `git log -S"<prefix>" -- packages`.

Then put the failure in one class. The class decides where the fix goes.

| Class | Signs | Fix lives in |
| --- | --- | --- |
| **Autopod defect** | Wrong or missing state transition, lost or contradictory evidence, daemon exception, a refusal that the recorded facts do not support, a misleading failure reason | This repository. Continue at step 4. |
| **Configuration** | Missing tool or dependency in the worker or validation image, wrong build/test/setup command, feed or credential not provisioned | The repository setup, profile or preset (`ap repository`, `ap profile`, `ap preset`). A frozen launch keeps its old configuration: see `docs/worker-profile-reliability.md`. |
| **Task or target repository** | A real check fails on the worker's change, or the check already fails on the base commit | Rework the task, or fix the target repository's baseline. Not an Autopod change. |
| **Provider or budget** | Quota, rate limit, authentication, budget stop | Provider accounts, budget, task size. |
| **Host or infrastructure** | Docker, network capacity, sandbox platform, daemon restart mid-run | The host. See `docs/infrastructure-recovery.md`. |

Two checks that settle most doubtful cases:

- **Is the base commit already red?** If the failing check fails without the
  worker's change, the failure is in the target repository or its setup.
- **Did the pod say the right thing at the right time?** A configuration failure
  that surfaced only after a full agent run, or with a reason that sent you to
  the wrong place, is also an Autopod defect in preflight or diagnostics. Record
  it as a second finding instead of stretching the first.

If the class is not an Autopod defect, stop here: report the class, the
evidence, and the concrete configuration or task change needed.

## 4. Trace the root cause

1. Grep the failure reason's fixed prefix to find where it is emitted, then walk
   back to the condition that triggered it.
2. Read the matching section of `packages/daemon/CLAUDE.md` (lifecycle,
   `processPod()`, validation engine, runtimes, containers) and the doc from the
   table above.
3. Date it: `git log --oneline -20 -- <file>` and `git blame` on the faulty
   lines. Read the code at the daemon release that ran the pod, not only at
   `main`.
4. Establish blast radius: which runtimes, execution targets (`local`,
   `sandbox`) and pod types share the path.

Do not stop at the line that threw. The root cause is the earliest point where
Autopod's state stopped matching reality.

## 5. Write the investigation

Create `investigations/<slug>/bug.md` and `contract.yaml`, matching the existing
folders there (gitignored; local working record).

`bug.md` front matter: `slug`, `reported_at`, `severity`, `status` (one of
`fix-ready`, `implemented-locally`, `resolved`, `deployed`),
`affected_packages`. Sections: **Symptom**, **Root Cause**, **Location**,
**Regression**, **Blast Radius**, **Fix**. Name the pod IDs observed and the
daemon commit inspected.

`contract.yaml` holds the scenarios (`given`/`when`/`then`) and the
`required_facts` that prove them, each with a test path and an exact command.
Check it parses:

```bash
ap spec check investigations/<slug>
```

Facts for this repository must run in the Linux pod image; see
`docs/conventions/convention-001-autopod-self-required-facts.md`.

## 6. Fix it and prove it

Write the regression test first and watch it fail for the reason in `bug.md`.
A test that was never red proves nothing about this failure.

| Failure area | Where the test goes |
| --- | --- |
| Lifecycle, transitions, retries | `packages/daemon/src/pods/pod-lifecycle.e2e.test.ts` or the module's co-located `.test.ts`, with `createTestDb()` and the mock factories in `src/test-utils/mock-helpers.ts` |
| HTTP behaviour | `packages/daemon/src/integration.test.ts` (`app.inject()`) |
| Runtime stream parsing | Add the captured payload as a fixture in that runtime's `.test.ts` before touching the parser |
| CLI output or flags | Co-located test in `packages/cli/src/commands/` |

Then make the smallest change that turns it green, and run:

```bash
npx pnpm --filter @autopod/daemon test -- <file>.test   # the regression test
npx pnpm build && npx pnpm lint && npx pnpm typecheck
npx pnpm test:pr                                        # bounded PR lane
```

Use `gh workflow run full.yml --ref <branch>` for changes to orchestration,
shared types or migrations (`docs/testing/ci.md`).

What counts as proof, in order:

1. The regression test, red before the fix and green after, with both outputs kept.
2. The affected package suite and the PR lane, with exact commands and results.
3. After merge and `/deploy-hosted-daemon`: the same kind of pod passing the
   point where the original failed, on the new release.

Mocked tests do not prove live Docker, sandbox or provider behaviour. If level 3
has not happened, say the fix is unverified live instead of calling it done.

## 7. Recover the original pod (owner decides)

Only after the cause is understood, and only on the owner's instruction. The
right command depends on what was preserved; inspect first, never guess:

- `ap retry-state <id>` and `ap rework <id>` — rework from preserved work.
- `ap recover-infrastructure <id>` — settled failed local Docker task.
- `ap checkpoint-recovery <id>`, `ap source-recovery <id>` — retained source.
- `ap continue-provider <id>`, `ap budget <pod> <tokens>` — provider or budget stops.
- `ap rerun <id>` — a new, distinct task from the same request.

Each has a matching `docs/*-recovery.md`. A pod that failed before the fix was
deployed keeps its frozen launch; a rerun is often cleaner than a rescue.

## Report

Close with a short report:

- **Pod(s):** IDs, runtime, execution target, daemon release.
- **Class:** one of the five, with the evidence that decided it.
- **Root cause:** file and line, and when it was introduced.
- **Fix:** what changed, or what configuration or task change is needed.
- **Proof:** commands run and results, including the red run; what is still unverified.
- **Pod recovery:** done, not done, or recommended next action for the owner.
