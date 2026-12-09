# @autopod/daemon — Developer Guide

The daemon is the backend server: a Fastify HTTP/WebSocket process that orchestrates AI agent pods
inside Docker (or Azure Container Apps Sandboxes) containers, manages their lifecycle, runs validation, and exposes a REST API.

## Directory Structure

```
src/
├── pods/             # Core pod orchestration (state machine, manager, repositories)
├── api/              # Fastify server, routes, plugins, WebSocket, MCP proxy
├── containers/       # Docker + Sandboxes container managers, network isolation
├── runtimes/         # Claude / Codex / Copilot stream parsers
├── validation/       # Multi-phase validation engine (lint/SAST/build/test/pages/facts/review)
├── profiles/         # Profile store, inheritance resolution, Zod validation
├── actions/          # Action engine, registry, audit trail
├── db/               # SQLite connection, migration runner, .sql files
├── images/           # Dockerfile generator, ACR client, image warming
├── worktrees/        # Git worktree ops, GitHub/ADO PR management
├── providers/        # Multi-provider auth/env (Anthropic, MAX, OpenAI, Foundry, Copilot, OpenRouter, Pi)
├── notifications/    # MS Teams webhook adapter + rate limiter
├── interfaces/       # Dependency-injection abstractions (ContainerManager, Runtime, etc.)
├── crypto/           # HMAC pod tokens, AES-256 credential encryption
├── safety/           # Fleet-wide safety event detection + storage
├── scheduled-jobs/   # DB-driven scheduler + reusable templates for recurring pods
├── security/         # Per-pod security scans (secrets, deps)
├── issue-watcher/    # GitHub/ADO issue triage agents
├── history/          # Pod history queries + retention
├── util/             # Cross-subsystem helpers
└── test-utils/       # createTestDb(), mock infrastructure factories
```

## The Pod Lifecycle

```
queued → provisioning → running → validating → validated → approved → merging → complete
                                     ↓                        ↓             ↓
                                   failed ←──── retry ────── rejected  merge_pending
                                     ↓
                               review_required

Any non-terminal state → killing → killed
running → awaiting_input (escalation) → running (on response)
running → paused → running (on nudge/resume)
```

Workspace pods are simpler (interactive, no agent, no validation):
```
queued → provisioning → running → complete  (branch auto-pushed on container exit)
```

### State machine (`src/pods/state-machine.ts`)

All transitions are validated at runtime. Key helpers:
- `validateTransition(from, to)` — throws `InvalidStateTransitionError` on illegal moves
- `isTerminalState(status)` — `complete | killed`
- `canReceiveMessage(status)` — `awaiting_input | paused`
- `canPause(status)` / `canNudge(status)` / `canKill(status)`

**Never call `pod.status = x` directly** — always go through `podRepository.updateStatus()` which
calls `validateTransition` first.

## processPod() — The Orchestration Loop

`src/pods/pod-manager.ts` is the largest module in the daemon. The main phases when a pod is dequeued:

1. **Provisioning** — create/reuse git worktree, spawn container, write credential files
2. **Skill resolution** — fetch custom slash-command content (local file or GitHub); failures are non-fatal and skipped
3. **System instructions** — `system-instructions-generator.ts` builds the container's `CLAUDE.md` with:
   task description, injected sections, MCP servers, actions, skills, memories, build/start commands,
   smoke pages, required facts, contract requirements, and custom instructions
4. **Provider credentials** — inject model provider tokens (Anthropic/MAX/OpenAI/Foundry/Copilot/OpenRouter/Pi), write files into container
5. **Agent spawn / resume** — start the runtime stream; Claude supports mid-stream recovery via `claude_session_id`
6. **Event consumption** — process `AgentEvent` stream: tool-use, escalations, progress reports, completion
7. **Validation** — multi-phase: setup → lint → SAST → build → test → health → pages → facts → AI task review, with optional advisory browser QA
8. **Readiness + completion** — compute Readiness Review, merge PR (if `autoMerge`) or push branch; transition to `complete`

### PR approval and external gates

Approval defers to `merge_pending` when the provider reports unresolved policies or CI failures.
For ADO, build policies drive code-repair feedback; queued reviewers and work-item policies
remain merge blockers but do not suppress failed-build feedback or become code-fix tasks.
Build feedback includes bounded provider error previews and a build link. Squash-only branch
policy selects squash when the caller has not explicitly chosen a method. Polling never changes
an already-recorded merge method or clears an uncertain admitted merge request: that still
requires reconciliation, not a status override.

When a parent names its linked child as its canonical PR fix, the child publishes
through the parent's source handoff using the exact checked commit and tree and
the predecessor lease from the parent's merge intent. Resume requires the same
proof. A checked GitHub fix does not rebase for base drift; the parent poller
owns provider mergeability. A checked ADO fix must already include the pinned
base or retain its original checkout for fresh checks on different source.
A durable parent publication-block reason is fenced to the current fix attempt;
no automatic push retry or coding follows a block. Ordinary approval on the child is refused. An authenticated human's
exact-source validation waiver can use the same parent handoff. The child
completes after delivery and the parent poller owns provider gates and merge.
The handoff keeps the original merge intent in the journal. Already-merged ADO PRs
may complete on provider-proven ancestry when a human extended the published
branch; GitHub provides the same read-only proof for journal-backed and legacy
sandbox approval reconciliation. This is external-delivery evidence only: open PR mutations remain bound
to the exact admitted SHA. Missing local worktrees prevent unsafe cleanup, not
source-proven completion. See `docs/merge-operator-recovery.md` at the repository
root for normal reconciliation and the explicit legacy-fix recovery command.

### Retries and validation loops

- Validation failures feed correction feedback back to the agent and loop (up to `maxValidationAttempts`, default 3)
- Human rejection via the `rejected` state resets the attempt counter for a fresh run
- `autoPauseAfterEscalations` — pod auto-pauses after N escalations if configured on the profile

### Escalation flow

1. Agent calls `ask_human` MCP tool → runtime emits `escalation` `AgentEvent`
2. Pod transitions `running → awaiting_input`
3. `pendingEscalation` stored by ID in the shared `PendingRequestsMap`
4. Human POSTs a response → `mcp-handler.ts` resolves the pending request
5. Pod transitions back to `running`; agent stream continues

The `PendingRequestsMap` is shared between `PodManager` and `MCP handler` — do not create separate instances.

### Recovery mode

`POST /pods/:podId/extend-attempts` raises the limit and requests a checks-only
retry on retained source. It does not pull the output branch, replace the
worker, start coding rework or publish results. Normal validation retry
admission still applies; a limit increase is not a retry authorization. Use
the explicit Rework/Fix Review action for coding changes.

`POST /pods/:podId/resume` acknowledges validation-only recovery after admission
checks without waiting for the validation pipeline to finish. Follow pod state and
events for the outcome; HTTP success is not a passing-validation receipt. In-flight
validation Resume calls coalesce while retaining resource-recovery idle guards.
Ordinary in-process `resumePod()` callers still await revalidation unless they opt
into `backgroundValidation`; push/PR and artifact paths retain their existing semantics.
The desktop Resume delivery handoff dismisses on acceptance, but retains errors
and uncertain network results without automatically resubmitting.

A soft token-budget pause (`status=paused`, `pauseReason=budget`) is a pending
approval, not a failure. `POST /pods/:podId/continue-budget`, Resume and the
compatibility `/message` reply (`ap tell`) all go through `approveBudgetPause`
or the same `continueBudgetPause` helper: they keep `maxBudgetExtensions`,
infrastructure-blocker and native Goal gates, record the extension and the
`running` transition, and over HTTP acknowledge before `handleCompletion`
finishes. A background completion failure still fails the pod with a
`failureReason`. In-process callers without `backgroundCompletion` still await it.

If `pod.recoveryWorktreePath` is set, `processPod()` mounts the existing worktree instead of
creating a new one and resumes the Claude pod via `claude_session_id`.
The flag is cleared **immediately** (one-shot) before the container starts — it will not re-trigger on
the next run.

## Adding a New Pod State

The full checklist (5 layers + verification) lives in the `/add-pod-state` skill —
run it whenever you're adding a `PodStatus` value. Skipping a layer typically means
the state is unreachable (transition table miss) or pods land in it and idle
(`processPod()` miss).

### Docker fix-pod rebase adoption

Every container-to-bare push in `pods/workspace-transfer.ts` goes through
`pushCommitsToBareViaStagingRef`. A non-fast-forward tip is refused unless the
pod has rewrite authority (`pods/fix-history-rewrite-policy.ts`: only the
parent's canonical PR fix pod on local Docker) and
`worktrees/rebase-rewrite-proof.ts` proves the rewrite is a rebase. Adoption
reuses the CAS `update-ref` against the captured tip and emits a durable activity
record. `prepareWorkspaceForValidation` adopts a proven rewrite before mirroring
files. Every other Docker divergence keeps the strict
`ValidationWorkspaceReconcileError`. `forceApprove` refuses compromised
worktrees (409 `WORKTREE_COMPROMISED`).

### Approval-time source updates

Ordinary GitHub approval preserves the exact validated published head when the
base moves and uses provider merge gates; it starts no new drift-only rewrite,
including after a checked historical rewrite. Missing/mismatched source or target
evidence fails closed. Existing admitted/prepared/active rewrite custody and
explicit source-update paths remain intact. ADO approval prepares rebased
candidates in independent Git checkouts, not in the approved worktree.
Append-only `approval_source_rewrites` facts bind the original
publication/remote SHA, base, candidate and current checks. A changed candidate
uses fresh validation-only provisioning (`skipAgent`), preserving attempt/retry
budgets and original resources; passing configured checks/review require a new
human approval. Publication uses the exact recorded predecessor lease rather
than `origin/<branch>` or an in-memory force allowance. Read-only status is
included in `ap source-recovery`. Missing/uncertain preparation evidence fails
closed; historical incidents do not acquire retroactive rewrite permission.
New Docker rewrite validations record the observed exact engine/full-container
key in the immutable dispatch before checks. Rewrite repair can use that settled,
logically published failed result only while the same original resource is known
stopped; it never stops, wakes or deletes it. Historical Docker failures without
maintained dispatch evidence remain blocked. See `docs/approval-rewrite-repair.md`
for independent checkout selection, targeted retry permission and fresh approval.

### Validation bypass and checked delivery

Ordinary branch and PR publication defaults to an immutable passing result tied
to the exact source. A signed-in human may instead defer validation or override
a failed or missing result on settled, exact saved Git source. That separate
waiver records actor, reason, lifecycle, commit and tree; it does not create a
pass or publish anything on its own. Ordinary delivery after a waiver requires
fresh human approval and the usual source, publication and provider gates. A
legacy skip flag or cached finding override cannot authorize unchecked delivery.
Use saved-work draft publication if an eligible PR task only needs review.
A Docker buffered exec timeout does not prove the command exited. Preserve
partial output and treat unknown cleanup as unsettled rather than sending the
timeout back for agent rework.

### Saved-work review-only draft publication

`saved-work-draft-pr.ts` owns a distinct human inspect/prepare/confirm workflow.
Its durable ledger binds actor/task/generation/repository/base, saved commit/tree
and a new branch. A promotion-only divergent sandbox checkpoint requires complete
imported proof reverified against local objects and its pod-owned quarantine ref.
Never substitute `latestVerified` for the latest imported snapshot or claim host
HEAD contains dirty sandbox work. Older source requires explicit selection.
Independent preparation preserves originals; push uses an empty exact-ref lease.
Uncertain effects reconcile positive exact evidence without replay. The
publication scan (`saved-work-publication-scan.ts`) diffs against a verified
target merge-base when available, otherwise scans the full tree, and records
redacted `publicationScan` evidence with distinct blocked/incomplete/failed codes.
Keep the receipt separate from `pod.prUrl` and ordinary delivery/merge controls. See
`docs/saved-work-draft-pr.md`; preserve the dedicated suites and Mac verification.

### Retention-safe task continuation

`ap retained-continuation` explicitly selects independent source for ordinary
PR/branch tasks, including custom workflows with independent review. It reuses
retained-checkpoint custody/epochs/accounting, not destructive Rework. Originals
are preserved; exact remote selection and prepare-only human repair are supported.
A separately previewed execution profile may select software/resources only;
original repository, AI, workflow, network and other authority remain frozen.
No coding worker starts or budget resets. Fresh checks/review and new reports
stop at validated for a separate authenticated human approval. Legacy recovery
controls remain blocked while this source is owned. Never clear custody to retry
or downgrade to an unaware binary after selection. See
`docs/retained-pod-continuation.md` at the repository root.

### Previously archived fleet cards

Creating fleet archives (including handled-elsewhere) is retired. Keep legacy
rows and their startup recovery fence; do not infer resource release, change
status or treat a historical human reference as delivery proof. Archive scope
and exact-ID lookup remain available. Visibility restoration does not resume
work. See [the archive runbook](../../docs/fleet-closeout.md).

### Infrastructure-held running originals

`ap recover-infrastructure` is a distinct human-bound control for settled failed
local Docker tasks with preserved clean source and recorded infrastructure needs.
It acquires custody before one non-destructive stop, reconciles uncertain stop
outcomes without replay, and independently provisions either checks-only source
or one owned coding repair. Repair candidates must be clean descendants and still
pass fresh checks/review/report capture. There is no budget reset, original wake,
automatic second repair worker or delivery authority. A canonical linked PR-fix
can use this explicit protocol only while its same-task/PR/branch root parent is
settled failed; that parent binding is rechecked through recovery. Automatic fix
recycling parks the parent rather than spending another attempt after an
infrastructure report or retained-checkpoint hold. Ordinary continuation/rewrite
still excludes linked fixes. See `docs/infrastructure-recovery.md` at the repository root for input qualification,
exact-request reconciliation, limitations and honest test evidence scope.

## Database

### Connection (`src/db/connection.ts`)

- `better-sqlite3` with WAL journal mode
- Single shared connection, synchronous API
- DB file defaults to `./autopod.db`; override with `DB_PATH` env var

### Migrations (`src/db/migrate.ts` + `src/db/migrations/*.sql`)

Migrations run automatically on startup (or when `createTestDb()` is called in tests).
Files are applied in filename order — always name new files with the next sequential
prefix. Browse the dir for the canonical list; key reference points:

- `001_initial.sql` — original `profiles`, `pods`, `escalations`, `events`
- 002–021 — early waves: injection, execution_target, network_policy, validation,
  progress/resume, action policy + audit, model providers, ADO PR, skills, private
  registries, heartbeat, token usage, commit tracking
- 022–117 — recent waves: safety events (ADR-018), audit chain (ADR-019),
  network-policy snapshot (ADR-020), sleep recovery (ADR-021), legacy self-report,
  phase token usage (ADR-016), screenshot retention (ADR-017), watchdog/kick,
  preflight conflict policy, legacy AC removal, advisory browser QA defaults,
  memory learning, spec-file carryover, canonical model migration,
  `agentDonePrompt`, scheduled-job templates, validation setup command,
  OpenRouter API key, pod Readiness Review, and scheduled-template field
  overrides

**To add a migration**: create `0NN_description.sql` in `src/db/migrations/`. Never
modify existing files. Never reuse a prefix — the runner uses the prefix as the
schema version, and a duplicate is silently skipped. (A `PreToolUse` hook now
blocks colliding prefixes locally; cross-branch collisions still need manual
rebase.)

## Container Management

### Docker (`src/containers/docker-container-manager.ts`)

Wraps Dockerode. Key responsibilities:
- **Spawn** — `createContainer()` builds the run config (image, env, mounts, memory limits, port bindings)
- **Port allocation** — random in range 10 000–48 999 to avoid collisions
- **Exec** — `execInContainer()` for running commands inside a live container
- **File I/O** — `writeFile()` / `readFile()` via tar stream (no `docker cp` CLI)
- **Log streaming** — `streamLogs()` returns an async iterable of log lines
- **Kill / remove** — `stopContainer()` + `removeContainer()` (always cleans up even on error)

Docker launch capabilities distinguish the host's total CPU/memory from current queue and
network pressure. A slow or failed `docker info` capacity check uses the last reported size
for up to 30 minutes. Without a recent report, normal new Docker launches are still admitted
within known limits, but wait in `queued` before provisioning. `ap status` and the activity
feed show the retry deadline and the sanitized probe diagnostic. The daemon releases the
queue slot between attempts, retries with backoff (30 s, 60 s, 120 s, then 5 min), restores
queued retry deadlines on restart, and accepts Kill while waiting. Existing containers do
not require a fresh host-size report to continue validation. Missing backends and invalid
allocations are still refused. For a pod failed by the old capacity probe error, use
`ap rework <pod>` with the retained workspace; `ap recover-infrastructure` is unchanged.

### Network isolation (`src/containers/docker-network-manager.ts`)

Creates a dedicated Docker bridge network per pod and applies iptables egress rules:
- `allow-all` — unrestricted outbound (default when no network_policy set)
- `deny-all` — blocks all outbound traffic
- `restricted` — hostname allowlist enforced through iptables + HAProxy SNI proxy

Denied restricted-egress attempts are emitted as `pod.firewall_denied` events
and can be queried through `/pods/:podId/firewall-denials`. Network and iptables
rules are torn down in `cleanup()` — always call it in the pod's finally block.

Each bridge consumes one dockerd address-pool subnet. Ordinary pruning never
touches retained-checkpoint bridges. On pool exhaustion,
`containers/retained-network-release.ts` releases superseded retained bridges,
oldest first, after recording them in `retained_network_releases`. Operators can
also run `ap release-retained-networks`. If no subnet can be freed at an ordinary
queued pod's first bridge allocation, the pod returns to `queued` with
`HOST_NETWORK_CAPACITY` and its prepared checkout. It releases the slot, retains
the deadline across restart, and retries four times (30 s, 60 s, 120 s, 5 min)
unless killed. Custody-owned dispatches and handoffs keep their own settlement
rules. Other network errors are not retried here. `/health?detail=full` reports
`docker.networks` pressure. Health and pressure pruning share the same
ownership checks. A stale completed Docker pod may release only its exact
empty bridge, after Docker confirms that the recorded container is missing
and that no container references the bridge. The pod record is preserved.
See `docs/hosted-daemon-docker-networks.md`.

### Sandboxes (`src/containers/sandbox-container-manager.ts`)

Azure Container Apps **Sandboxes** backend — the replacement for the former ACI manager.
Implements the same `ContainerManager` interface and is selected when
`profile.executionTarget === 'sandbox'`. Activates when `AZURE_SUBSCRIPTION_ID` +
`AZURE_RESOURCE_GROUP` are set.

The manager logic is **implemented and unit-tested** against a `SandboxApiClient` seam
(`sandbox-api-client.ts`) and a concrete Azure adapter (`azure-sandbox-api-client.ts`). It owns
the mapping between the `ContainerManager` contract and the Sandboxes data plane: bundle selection
from `memoryBytes` (`resolveSandboxTier` over the single XS–3XL catalog in `sandbox-tiers.ts`;
L default, XL/2XL/3XL exact opt-in, no clamp or fallback), egress-policy translation from `networkPolicyMode` +
`allowedHosts` (`egressPolicyForMode`), buffered exec/file I/O, host-volume upload at spawn,
directory sync-back through file list/read, `stop`/`start` → `begin_stop`/`begin_resume`, and an
`execStreaming` native-or-buffered fallback.
Unlike ACI, Sandboxes supports all `network_policy` modes (allow-all / deny-all / restricted) via
its native per-sandbox egress policy, so the profile-validator does not reject any mode for this
target.

Current preview caveats:
- Region: the 2026-06-25 spike confirmed `swedencentral` and `northeurope`; `westeurope` was not
  listed for `Microsoft.App/sandboxGroups`. The daemon defaults to `swedencentral`.
- Warm images: sandbox pods require `profile.warmImageTag` and it must be an ACR-qualified tag.
  Missing/local-only tags fail before provisioning. With `ACR_REGISTRY_URL`, the daemon also checks
  that the tag exists in ACR before creating the sandbox.
- ACR auth: private image pulls use `AZURE_SANDBOX_IMAGE_PULL_IDENTITY_RESOURCE_ID`, a
  user-assigned identity attached to the sandbox group and granted `AcrPull` on the registry.
  The current preview data plane still asks for `registryCredentials` during disk-image creation,
  so the adapter mints a short-lived ACR refresh token from the daemon identity for each ACR warm
  image request. `AZURE_SANDBOX_REGISTRY_USERNAME` + `AZURE_SANDBOX_REGISTRY_TOKEN` are supported
  only for smoke/diagnostic override tokens.
- RBAC: `Container Apps SandboxGroup Data Owner` is data-plane only. Creating or reading the
  sandbox group also needs control-plane rights such as resource-group `Contributor`/`Owner`, or
  set `AZURE_SANDBOX_ASSUME_GROUP_EXISTS=1` for a pre-created group.
- Streaming exec runs over the data plane's WebSocket endpoint
  (`wss://…/sandboxes/{id}/exec/stream`) — protocol documented in
  `docs/azure-container-apps-sandboxes.md`. The preview Python SDK
  (`azure-containerapps-sandbox==0.1.0b3`) still only exposes buffered exec; the WS shape
  comes from the JS reference SDK (`@azure/containerapps-sandbox@1.0.0-beta.1`). The
  non-TTY variant is `AzureSandboxApiClient.execStream()`; the interactive TTY variant is
  `AzureSandboxApiClient.attachTerminal()` (`stdin`/`resize` frames), surfaced through
  `SandboxContainerManager.attachTerminal()` and the `ContainerManager.attachTerminal?()` seam,
  and wired to the daemon terminal route (`WS /pods/:podId/terminal`) for sandbox pods. Both
  stage the command as an executable wrapper script because the exec-stream `start.command` is
  `execve`d literally (not shell-interpreted); the files API writes it as `root:0644`, so it is
  `chmod 0755`'d as root before exec.
- Interactive workspace pods (`ap shell` / `ap workspace`) are supported on sandbox: pod creation
  requires the target's `ContainerManager.attachTerminal` capability (the old local-only gate is
  gone), the CLI attaches through the daemon terminal WebSocket instead of `docker exec`, and
  `attachTerminal` resumes an auto-suspended sandbox first (the platform memory-snapshots idle
  sandboxes after ~15 min; tmux carries the session across reconnects).
- Sandboxes do not support Docker bind mounts. The supported workspace model is snapshot upload at
  spawn, pod provisioning copies `/mnt/worktree` staging into writable `/workspace`, and sync-back
  extracts `/workspace` through `extractDirectoryFromContainer`. Host edits after spawn are not
  live-mounted into the sandbox.
- Volume archives (the worktree and the whole bare repository) are spooled to a host temporary
  file and uploaded chunk by chunk, with bounded concurrency and a size limit
  (`SANDBOX_VOLUME_UPLOAD_CONCURRENCY`, `SANDBOX_VOLUME_MAX_ARCHIVE_BYTES`). Never buffer a
  volume archive in memory: the bare repository can be gigabytes and several pods provision at
  once. Sandbox checkpoints import incremental bundles for the same reason; a complete-history
  bundle is stored as a duplicate pack on every checkpoint.
- `AUTOPOD_CONTAINER_HOST` must be reachable from Azure sandboxes for MCP. Do not rely on
  `host.docker.internal` outside Docker; use a Tailscale/private/public route and make sure
  restricted network policy allowlists the derived MCP host.

### Sandbox reaping (`src/pods/sandbox-terminal-reaper.ts`, `src/pods/sandbox-orphan-reaper.ts`)

A stopped Docker container is free; an orphaned sandbox bills cold storage forever. Three layers:

1. Inline — every terminal transition in `pod-manager.ts` is preceded by
   `cleanupContainer(pod, label, 'kill')`, which also clears `container_id` for sandbox pods.
2. `SandboxTerminalReaper` — DB-driven backstop for a failed/timed-out inline kill. Sweeps
   terminal pods that still hold a `container_id`; preserves the workspace before deleting a
   `failed` pod's sandbox.
3. `SandboxOrphanReaper` — platform-driven. Lists the sandbox group and deletes sandboxes that
   **no pod row references at all** (the only leak shape a DB-driven sweep cannot see). Gated on
   `labels.managedBy === 'autopod'` — the group is shared infrastructure — and on a known age
   older than `SANDBOX_ORPHAN_REAPER_MIN_AGE_MS`; a sandbox with an unknown `createdAt` is
   reported, never deleted. Lists **before** reading the DB claim set so a concurrent spawn reads
   as claimed. Requires `SandboxApiClient.listSandboxes` — absent it, reaping disables itself
   with a warning rather than silently no-opping.

Disk images, snapshots and volumes have **no** reaper. Disk images are GC'd only when
`ensureDiskImage` runs for the same `sourceImageHash` at a newer digest.

For a fresh Codex sandbox spawn, an exhausted empty-403 refusal during runtime
config identifies the upload, install, or readability check before Codex
streaming began. This does not establish whether the setup shell command ran
or whether the task can restart. The operator message names the config step;
the separate infrastructure recovery disposition tracks restart admission and
sandbox custody. A replacement still requires exact non-dispatch evidence,
remaining startup budget, and confirmed deletion of the previous sandbox. A
worker retry authorization does not increase the sandbox startup budget.

Operator setup and smoke commands live in `docs/azure-container-apps-sandboxes.md`.

## Runtimes

Each runtime in `src/runtimes/` implements the `Runtime` interface:
- `spawn(options)` → `AsyncIterable<RuntimeEvent>`
- `resume(podId, message)` → `AsyncIterable<RuntimeEvent>`

`RuntimeEvent` includes internal usage checkpoints outside the public `AgentEvent`
activity union. See [Codex usage accounting](../../docs/codex-usage-accounting.md)
for live counters, verified cap stops, finality, and non-waiving review deferral.

### Claude turn finality

One `claude -p` process can write several `result` frames: it waits for background
tasks (Bash `run_in_background`, background agents) and continues in the same session
on their notification, and a resumed session can settle leftover work first.
`runtimes/claude-turn-finality.ts` therefore holds each result until it is final.
More turn frames make it intermediate: no kill and no completion. Result usage
is committed separately, as soon as each result arrives. A result written with
non-ambient background tasks pending,
before `report_task_summary` in that invocation, while the pod is `running` with no
pending human decision, waits for the CLI to continue. The wait is bounded by
`AUTOPOD_CLAUDE_BACKGROUND_WAIT_MS` (default 25 min, clamped 3 min below
`AUTOPOD_STUCK_RUNNING_THRESHOLD_MS`). A turn that never finished yields a fatal
`turnInterrupted` error after verified termination. The consumer then fails the pod
without validation and settles the run as `turn_interrupted`. It preserves the
workspace through the budget-stop owner, so `ap rework` continues without a retry
authorization; Resume and Retry checks are refused. A final result keeps the 30 s
`AUTOPOD_POST_COMPLETE_GRACE_MS` retained-completion behaviour.

### Claude result accounting

A no-credentials Claude Code **2.1.318** probe used a temporary HOME/config and a
loopback Anthropic Messages SSE stub. The stub returned different token counts
on every request. Two prompts on one `-p --input-format stream-json` process,
and separate `-p` processes joined by `--resume`, produced:

| Result | `usage` (direct input / cache read / cache creation / output) | `total_cost_usd` | Sum of `model_usage_since_last_result.*.costUSD` |
| --- | --- | ---: | ---: |
| First invocation | 100 / 200 / 300 / 10 | 0.001635 | 0.001635 |
| Resumed invocation | 200 / 400 / 600 / 20 | 0.004905 | 0.003270 |
| Multi-result process, first | 300 / 600 / 900 / 30 | 0.004905 | 0.004905 |
| Multi-result process, second | 400 / 800 / 1200 / 40 | 0.011445 | 0.006540 |

`usage` is per result (do not difference it); `modelUsage` and
`total_cost_usd` include previous results and resumed history. Store the cost
cursor by pod and native session in the same transaction as pod, phase and
provider-attempt accounting. A legacy resume without a cursor takes the native
per-result cost when available. Otherwise its first cumulative value only
establishes a baseline: historical spend and new spend cannot be separated.
Later cumulative results can recover cost across gaps. Usage that the CLI
neither emitted nor included in a later cumulative observation cannot be
recovered by this path; an interrupted turn remains partial, not completed.

Stream parsers are the tricky part — each vendor's SSE format is different. When adding parser logic,
add test cases to the co-located `.test.ts` covering partial chunks, multi-event lines, and error frames.

### File activity logs

Coding-agent runs baseline `/workspace` after provisioning and before pulling the runtime
stream, observe it every 15 seconds, and flush observations before normal completion.
`pods/workspace-file-observer.ts` uses the container abstraction for both execution targets.
Native file notifications are superseded only after a successful baseline: this gives Claude,
Codex, Pi and Copilot the same File log behavior, including Python/Bash edits, without duplicate
native/observed rows or treating a failed/no-op tool attempt as a successful change. Tool logs
remain available. Runtime-specific native-edit preferences are generated independently of
code-navigation MCP selection; justified generators/scripts remain allowed.

Observed events carry `source: 'workspace'` and mean a **net content/mode change at observation
time**, not one tool call or an exact write timestamp. Repeated dirty-file changes and commits
between observations are detected; a commit of unchanged bytes is not another edit. Renames
are delete/create. Ignored untracked files and submodule internals are excluded; tracked files
remain observable even when ignored. Symlink contents are not followed. Changes made and reverted
entirely between observations, including intermediate revisions, are not a complete edit history.
Log counts are not final branch diff statistics, and resumes establish a fresh baseline.

Snapshots are read-only and bounded (10-second exec, 30,000 files, 4 MiB manifest, 16 MiB per dirty
file and 64 MiB total dirty bytes). Malformed, failed or oversized observations retain the last
good baseline and report incomplete tracking once per run; initial-baseline failure retains
legacy native events for that run. Cancellation/supersession suppresses late results. No source
contents or diffs are emitted by the observer. Repository `.gitignore` owns exclusion of ordinary
untracked build output; nonignored generated files are workspace changes, not proof the agent
personally wrote them.

Workspace observations supply net changes, while confirmed runtime operations supply edit counts
and inspection evidence. Codex paginated history uses the invocation's bounded completion snapshot
to select a contiguous native turn. It verifies successful read-only commands and completed patches
from native `item_completed` records. The daemon checks stdout command and patch projections against
that turn without equating their IDs. Code Mode calls to `exec` and `wait` provide no edit or read
credit by themselves.

Paginated runs reconcile each net workspace delta with native operations strictly between adjacent
captures in the guest clock domain. Captures bracket file sampling and use guest monotonic time to
detect clock steps. A read must finish before the edit starts. Missing boundaries, ambiguous timing,
unmatched changes, or opaque activity leave Process Health partial. The daemon stores bounded
normalized activities and coverage before settling the coding run. A quality-proof miss preserves
the terminal decision, usage accounting, and validation path. Public File rows and historical scoring
semantics are unchanged.

## Validation Engine (`src/validation/local-validation-engine.ts`)

Runs inside the pod container in phases:
1. **Setup** — optional `profile.validationSetupCommand`; uses `buildTimeout`
2. **Lint** — optional `profile.lintCommand`
3. **SAST** — optional `profile.sastCommand`
4. **Build** — runs `profile.buildCommand`; captures stdout/stderr
5. **Test** — optional `profile.testCommand`
6. **Health check** — polls `profile.healthPath` until 200 or timeout
7. **Smoke pages** — `@autopod/validator` generates a Playwright script; executed inside container; results parsed
8. **Acceptance criteria** — runs executable AC checks where possible; reviewer owns non-executable checks
9. **Required facts** — executes contract proof commands and records evidence YAML
10. **AI task review** — sends diff + task description + contract context to reviewer model; returns pass/fail with notes
11. **Advisory browser QA** — optional screenshot-backed browser reviewer evidence; does not change blocking validation outcome

Each phase result is stored via `validationRepository`. The pod manager reads results to decide
whether to retry or proceed to `validated`. Advisory results are merged into
validation history and Readiness Review; blocking retries are driven by the
required validation phases.

### Isolated local reviewer restart evidence

A local reviewer reserves one container. At create time its full Docker ID and
run labels are inspected between matching engine IDs. Migration 300 stores
that exact resource key once on the run; it never backfills an old container
ID. The ordinary hosted restart gate can qualify an uncertain, clean reviewer
only on the current fenced generation and configuration, after the same engine
omits the container and returns its exact not-found response. This is execution
evidence only: reviewer usage, outcome, and retry eligibility do not change,
and the parent worker still needs its own proof. Logs or a later 404 cannot
supply a missing creation-time binding.

### Screenshot artifacts

Validation screenshots are **never committed to the pod's branch**. They go to a
dedicated ref, `autopod/screenshots/<podId>`, via
`validation/screenshot-artifacts.ts` → `WorktreeManager.pushArtifactBranch()`,
and the PR body embeds raw URLs against that ref. Committing them onto the
branch injects a file the agent never wrote into the reviewed change, which
fails repo-level provenance and changed-files gates (a capsule-gated repo
rejected every pod on the trailing `chore: add validation screenshots` commit).

- The tree is built in a throwaway `GIT_INDEX_FILE` and committed parentless, so
  the pod's branch, index and HEAD are untouched.
- The push is non-fatal. On failure the PR body drops its Screenshots section
  rather than emitting links to a ref that does not exist.
- ADO pods skip it entirely — `AdoPrManager` uploads PR attachments instead.
- Artifact refs are **not** garbage-collected, so a merged PR keeps rendering its
  screenshots. Prune the namespace when the branch list gets noisy.

## Profiles (`src/profiles/`)

- `profile-store.ts` — CRUD backed by SQLite; credentials encrypted with AES-256 before storage
- `inheritance.ts` — resolves the `extends` chain (deep merge, child values win)
- `profile-validator.ts` — Zod schema; call `validateProfile()` before persisting

Profiles are the primary configuration surface — runtimes, model providers,
network policy, validation setup/lint/SAST/build/test commands, advisory
browser QA defaults, agent completion prompts, MCP servers, skills, sidecars,
private registries, and action policy are all profile fields.

## Tool-pack CLI software

Composable tool packs may declare optional `clis` (shared `cli-tool.schema.ts`).
`images/cli-tools.ts` selects/deduplicates definitions, checks capabilities and reserved
names, generates public pinned installation/probe commands, and renders agent guidance.
The launch resolver passes selected CLIs through `ImageBuilder.resolveEnvironment()`;
`resolvedEnvironment.cliInstallCommands` participates in software-image identity and
runs after foundation preparation as the worker user. Keep usage text out of image
identity while retaining it in the frozen launch digest. Do not default new fields
into historical tool-pack snapshots or replace existing environment/runtime binaries.

See `docs/tool-pack-clis.md` at the repository root for supported public sources,
private-source limitations and the opt-in Docker fixture. Hindsight's nested model
execution is not accepted simply because its executable can be installed.

## Actions System (`src/actions/`)

Agents call `execute_action` via the escalation MCP server. The daemon:
1. Looks up the `ActionDefinition` in `action-registry.ts` (populated from `profile.actions`)
2. Runs the appropriate handler (`src/actions/handlers/`) — Azure, ADO, GitHub, or generic HTTP
3. Writes an audit entry to `action_audit` table via `action-audit-repository.ts`
4. Returns the result back through the MCP pending-request channel

## API Server (`src/api/server.ts`)

Fastify app with:
- **Plugins**: `cors`, `rate-limit`, `request-logger`, `auth`
- **Routes**: `/pods`, `/profiles`, `/health`, `/diff`, `/terminal` (WebSocket),
  `/memory`, `/pods/memory-workspace`, `/scheduled-jobs`,
  `/scheduled-job-templates`, `/issue-watcher`, `/actions`, `/skills`, `/files`,
  `/screenshots`, `/pods/series`
- **WebSocket**: `websocket.ts` streams `SystemEvent` payloads to connected clients
- **MCP proxy**: `mcp-handler.ts` bridges HTTP POST requests from containers to the daemon's
  in-process MCP server, injecting auth and stripping PII from responses

Auth uses Entra JWT validation when `ENTRA_TENANT_ID` and `ENTRA_CLIENT_ID` are set. The daemon
accepts `ENTRA_AUDIENCE` as a comma-separated override; otherwise it accepts
`api://<client-id>`, the raw client ID, and legacy `api://autopod`. Dev auth only accepts local
tokens when `AUTOPOD_ALLOW_DEV_AUTH=1` is explicitly set.

## Testing

### Unit tests

Co-located `.test.ts` files. Use Vitest. Mock heavy deps (Dockerode, runtime streams) via `vi.mock()`
or by passing mock instances to constructors.

### `createTestDb()` (`src/test-utils/mock-helpers.ts`)

```ts
const { db, sessionRepo, profileRepo, ... } = await createTestDb();
```

- Creates an **in-memory SQLite** database with all migrations applied
- Returns real repository instances wired to it
- Safe to call in `beforeEach` — each call gives a fresh database

### Mock infrastructure

`mock-helpers.ts` also exports factory functions for mocked `ContainerManager`, `Runtime`,
`NetworkManager`, and `WorktreeManager`. Wire these into `PodManager` constructor for unit tests
that need to exercise orchestration logic without Docker.

### Integration tests

- `src/integration.test.ts` — HTTP endpoints via `app.inject()`; creates a real Fastify app with mocked infra
- `src/pods/pod-lifecycle.e2e.test.ts` — drives the full state machine with mocked container/runtime

### Stream parser tests

Each runtime has a `.test.ts` with fixture payloads. When a vendor changes their streaming format,
add a fixture here before touching the parser.

## Common Gotchas

- **Unexpected restarts** — `util/daemon-run-record.ts` writes `<DB_PATH>.daemon-run.json`
  (memory sample every 15 s, stop request on shutdown). After a crash or kill the next start
  logs it, reports it in `/health?detail=full` (`process.previousRun`) and appends it to sandbox
  restart-recovery reasons. Do not make those reason strings depend on it for matching: the
  provisioning hold compares by prefix so a held pod keeps its first recorded cause.

- **Commit polling** runs in a background `setInterval` every 60 s while a pod is `running`.
  It never throws — failures are logged and swallowed. Stop it in the pod's cleanup path.

- **MAX provider token refresh** — OAuth tokens expire mid-pod. `getResumeEnv()` re-fetches a
  fresh token on every resume call. Don't cache provider credentials past a single run.

- **Skills are non-fatal** — `skill-resolver.ts` catches all errors and returns only the skills that
  resolved successfully. A GitHub fetch timeout (15 s) will silently drop that skill.
  Builtin discovery and launch-time reading prefer repo-root `.agents/skills/`,
  falling back to `.claude/skills/` for legacy-only names. Shared skills are discovered
  directly from their canonical directories, not by following Claude's symlink aliases.
  `SKILLS_DIR` replaces both defaults; launch reading still requires realpath containment
  within these fixed roots or explicitly enrolled `skillRoots` and enforces its byte bound.

- **Workspace pods** skip validation, skip PR creation, and never auto-complete. The container
  exits when the user disconnects; the pod transitions to `complete` and the branch is pushed.

- **MCP URL rewriting** — the daemon proxies MCP calls from containers via `/api/mcp/:podId`.
  Container-side, the URL is `http://${AUTOPOD_CONTAINER_HOST}/api/mcp/${SESSION_ID}`. Override
  `AUTOPOD_CONTAINER_HOST` in dev if the container can't reach the default host.

- **Port range** — containers bind to a random port in 10 000–48 999. If you see port conflicts in
  tests, check that test teardown actually removes containers.
